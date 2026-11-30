import { randomUUID } from "node:crypto";
import { config } from "./config";
import { AppError } from "./errors";
import { log } from "./logger";
import { Payout, PayoutDoc, PayoutProcess, Recipient } from "./models";
import { paystack, PaystackError } from "./paystack";
import { backoffMs, parseKePhone, toMinor } from "./utils";

// ---------------------------------------------------------------- recipients
export interface CreateRecipientInput {
    payoutProcess: PayoutProcess;
    recipientName: string;
    accountNumber: string;
    /** BANK_ACCOUNT: the bank's code (see GET /v1/banks). */
    bankCode?: string;
    /** MPESA_BUSINESS_ACCOUNT: PAYBILL or TILL. */
    businessType?: "PAYBILL" | "TILL";
    /** MPESA_BUSINESS_ACCOUNT / PAYBILL: default account number to pay into (can be overridden per payout). */
    accountReference?: string;
    email?: string;
    metadata?: Record<string, unknown>;
}

export async function createRecipient(
    recipientData: CreateRecipientInput,
    idempotencyKey?: string,
) {
    if (idempotencyKey) {
        const existing = await Recipient.findOne({ idempotencyKey });
        if (existing) return { recipient: existing, created: false };
    }

    let type: string;
    let bankCode: string;
    let accountNumber = recipientData.accountNumber.trim();

    switch (recipientData.payoutProcess) {
        case "BANK_ACCOUNT":
            type = "kepss";
            bankCode = recipientData.bankCode!;

            break;

        case "MPESA_ACCOUNT": {
            const phone = parseKePhone(accountNumber);
            if (!phone)
                throw new AppError(
                    422,
                    "INVALID_PHONE",
                    "accountNumber must be a valid Kenyan mobile number",
                );
            type = "mobile_money";
            bankCode = "MPESA";
            accountNumber = phone.local; // Paystack's Kenya docs use the 07xx format for recipients

            break;
        }

        case "MPESA_BUSINESS_ACCOUNT":
            type = "mobile_money_business";
            bankCode =
                recipientData.businessType === "TILL" ? "MPTILL" : "MPPAYBILL";

            break;
    }

    let apiResponse: any;
    try {
        apiResponse = await paystack.createRecipient({
            type,
            name: recipientData.recipientName,
            account_number: accountNumber,
            bank_code: bankCode,
            currency: "KES",
            ...(recipientData.email ? { email: recipientData.email } : {}),
        });
    } catch (e) {
        if (e instanceof PaystackError)
            throw new AppError(
                e.isDefinitive ? 422 : 502,
                "PROVIDER_ERROR",
                `Paystack: ${e.message}`,
            );

        throw e;
    }

    try {
        const recipient = await Recipient.create({
            idempotencyKey,
            payoutProcess: recipientData.payoutProcess,
            recipientName: recipientData.recipientName,
            accountNumber,
            bankCode,
            businessType: recipientData.businessType,
            accountReference: recipientData.accountReference,
            email: recipientData.email,
            currency: "KES",
            metadata: recipientData.metadata,
            provider: {
                recipientCode: apiResponse.recipient_code,
                raw: apiResponse,
            },
        });

        return { recipient, created: true };
    } catch (e: any) {
        if (e?.code === 11000 && idempotencyKey) {
            const existing = await Recipient.findOne({ idempotencyKey });
            if (existing) return { recipient: existing, created: false };
        }

        throw e;
    }
}

export async function getRecipient(id: string) {
    const recipient = await Recipient.findById(id);

    if (!recipient)
        throw new AppError(
            404,
            "RECIPIENT_NOT_FOUND",
            `No recipient with id ${id}`,
        );

    return recipient;
}

export async function deleteRecipient(id: string) {
    const recipient = await Recipient.findByIdAndDelete(id);

    if (!recipient)
        throw new AppError(
            404,
            "RECIPIENT_NOT_FOUND",
            `No recipient with id ${id}`,
        );

    return recipient;
}

export async function listRecipients(filters: {
    payoutProcess?: string;
    accountNumber?: string;
    page: number;
    limit: number;
}) {
    const q: Record<string, any> = {};

    if (filters.payoutProcess) q.payoutProcess = filters.payoutProcess;
    if (filters.accountNumber)
        q.accountNumber =
            parseKePhone(filters.accountNumber)?.local ?? filters.accountNumber;

    const [data, total] = await Promise.all([
        Recipient.find(q)
            .sort({ createdAt: -1 })
            .skip((filters.page - 1) * filters.limit)
            .limit(filters.limit),
        Recipient.countDocuments(q),
    ]);

    return { data, page: filters.page, limit: filters.limit, total };
}

// ------------------------------------------------------------------- payouts
export interface CreatePayoutInput {
    recipientId: string;
    amountKES: number;
    reason?: string;
    /** Paybill recipients: account number to credit at the paybill. Falls back to the recipient's default. */
    accountReference?: string;
    successfulCallbackUrl: string;
    failedCallbackUrl: string;
    metadata?: Record<string, unknown>;
}

export async function createPayout(
    payoutData: CreatePayoutInput,
    idempotencyKey?: string,
) {
    if (idempotencyKey) {
        const existing = await Payout.findOne({ idempotencyKey });
        if (existing) return { payout: existing, created: false };
    }

    const recipient = await getRecipient(payoutData.recipientId);
    const max =
        recipient.payoutProcess === "MPESA_ACCOUNT" ? 150_000 : 50_000_000;

    if (payoutData.amountKES > max)
        throw new AppError(
            422,
            "AMOUNT_TOO_LARGE",
            `Maximum single payout to this recipient type is KES ${max}`,
        );

    const isPaybill = recipient.bankCode === "MPPAYBILL";
    const accountReference =
        payoutData.accountReference ?? recipient.accountReference;

    if (isPaybill && !accountReference)
        throw new AppError(
            422,
            "ACCOUNT_REFERENCE_REQUIRED",
            "Paybill payouts need an accountReference",
        );

    const id = randomUUID();

    try {
        await Payout.create({
            _id: id,
            idempotencyKey,
            recipientId: recipient._id,
            payoutProcess: recipient.payoutProcess,
            status: "PENDING",
            amountKES: payoutData.amountKES,
            amountMinor: toMinor(payoutData.amountKES),
            currency: "KES",
            reason: payoutData.reason,
            accountReference,
            successfulCallbackUrl: payoutData.successfulCallbackUrl,
            failedCallbackUrl: payoutData.failedCallbackUrl,
            metadata: payoutData.metadata,
            provider: { reference: `trf_${id}` },
            // Park the verifier briefly while we make the initiation call below.
            verification: {
                attempts: 0,
                nextVerifyAt: new Date(Date.now() + 60_000),
            },
        });
    } catch (e: any) {
        if (e?.code === 11000 && idempotencyKey) {
            const existing = await Payout.findOne({ idempotencyKey });
            if (existing) return { payout: existing, created: false };
        }

        throw e;
    }

    try {
        // TODO : Confirm paybill "account_reference" field data
        const apiResponse = await paystack.initiateTransfer({
            source: "balance",
            amount: toMinor(payoutData.amountKES),
            currency: "KES",
            reference: `trf_${id}`,
            recipient: recipient.provider.recipientCode,
            ...(payoutData.reason ? { reason: payoutData.reason } : {}),
            ...(isPaybill ? { account_reference: accountReference } : {}),
        });

        await Payout.updateOne(
            { _id: id, status: "PENDING" },
            {
                $set: {
                    // Never trust an immediate "success" here; the verifier confirms the final state.
                    status:
                        apiResponse.status === "otp"
                            ? "AWAITING_OTP"
                            : "PENDING",
                    "provider.transferCode": apiResponse.transfer_code,
                    "provider.raw": apiResponse,
                    "verification.nextVerifyAt": new Date(Date.now() + 3_000),
                },
            },
        );
    } catch (e) {
        if (e instanceof PaystackError && e.isDefinitive) {
            await finalizePayout(id, "FAILED", {
                code: "PROVIDER_REJECTED",
                reason: e.message,
            });
        } else {
            // Unclear (timeout / 5xx): the transfer may or may not exist. Verifier checks by reference.
            log.warn("transfer initiation unclear, leaving PENDING", {
                payoutId: id,
                error: (e as Error).message,
            });

            await Payout.updateOne(
                { _id: id },
                {
                    $set: {
                        "verification.nextVerifyAt": new Date(
                            Date.now() + 15_000,
                        ),
                    },
                },
            );
        }
    }

    return { payout: (await Payout.findById(id))!, created: true };
}

/** Only needed if OTP confirmation is enabled for transfers on your Paystack account. */
export async function finalizePayoutOtp(id: string, otp: string) {
    const payout = await getPayout(id);

    if (payout.status !== "AWAITING_OTP" || !payout.provider.transferCode)
        throw new AppError(
            409,
            "NOT_AWAITING_OTP",
            "Payout is not waiting for an OTP",
        );
    try {
        await paystack.finalizeTransfer(payout.provider.transferCode, otp);
    } catch (e) {
        if (e instanceof PaystackError)
            throw new AppError(422, "OTP_REJECTED", e.message);

        throw e;
    }

    await Payout.updateOne(
        { _id: id },
        {
            $set: {
                status: "PENDING",
                "verification.nextVerifyAt": new Date(Date.now() + 3_000),
            },
        },
    );

    return Payout.findById(id);
}

export async function finalizePayout(
    id: string,
    outcome: "SUCCESS" | "FAILED",
    info: { code?: string; reason?: string; raw?: unknown } = {},
): Promise<any> {
    const set: Record<string, unknown> = {
        status: outcome,
        "callback.state": "PENDING",
        "callback.attempts": 0,
        "callback.nextAttemptAt": new Date(),
        "verification.nextVerifyAt": null,
    };

    if (outcome === "SUCCESS") set.paidAt = new Date();
    else {
        set.failureCode = info.code;
        set.failureReason = info.reason;
    }

    if (info.raw !== undefined) set["provider.raw"] = info.raw;

    const doc = await Payout.findOneAndUpdate(
        { _id: id, status: { $in: ["PENDING", "AWAITING_OTP"] } },
        { $set: set },
        { new: true },
    );

    if (doc)
        log.info("payout finalized", {
            payoutId: id,
            outcome,
            code: info.code,
        });

    return doc;
}

export async function reconcilePayout(id: string): Promise<any> {
    const payout: PayoutDoc | null = await Payout.findById(id);
    if (!payout) return null;

    let data: any = null;
    try {
        data = await paystack.verifyTransfer(payout.provider.reference);
    } catch (e) {
        if (!(e instanceof PaystackError)) throw e;
        log.warn("transfer verify failed", {
            payoutId: id,
            status: e.httpStatus,
            error: e.message,
        });
        // Initiation never confirmed and Paystack has no record after 5 min -> it was never created.
        if (
            e.httpStatus === 404 &&
            !payout.provider.transferCode &&
            Date.now() - payout.createdAt.getTime() > 5 * 60_000
        ) {
            return finalizePayout(id, "FAILED", {
                code: "NOT_FOUND_AT_PROVIDER",
                reason: "Transfer was never created at Paystack",
            });
        }
    }

    if (data) {
        const s: string = data.status;
        if (s === "success") {
            return payout.status === "SUCCESS"
                ? payout
                : finalizePayout(id, "SUCCESS", { raw: data });
        }

        if (["failed", "reversed", "rejected", "blocked"].includes(s)) {
            if (payout.status === "SUCCESS") {
                await Payout.updateOne(
                    { _id: id },
                    { $set: { needsReview: true } },
                );
                log.error(
                    "payout reversed after success - manual review needed",
                    { payoutId: id },
                );
                return payout;
            }

            return finalizePayout(id, "FAILED", {
                code: s === "reversed" ? "REVERSED" : "TRANSFER_FAILED",
                reason: String(data.gateway_response ?? `Transfer ${s}`),
                raw: data,
            });
        }

        if (s === "otp" && payout.status === "PENDING") {
            await Payout.updateOne(
                { _id: id, status: "PENDING" },
                { $set: { status: "AWAITING_OTP" } },
            );

            return Payout.findById(id);
        }
    }

    if (payout.status === "PENDING") {
        await Payout.updateOne(
            { _id: id, status: "PENDING" },
            {
                $set: {
                    "verification.nextVerifyAt": new Date(
                        Date.now() +
                            backoffMs(
                                payout.verification?.attempts ?? 1,
                                config.workers.maxVerifyDelayMs,
                            ),
                    ),
                },
            },
        );
    }

    return Payout.findById(id);
}

export async function getPayout(id: string) {
    const payout = await Payout.findById(id);

    if (!payout)
        throw new AppError(404, "PAYOUT_NOT_FOUND", `No payout with id ${id}`);

    return payout;
}

export async function deletePayout(id: string) {
    const payout = await Payout.findByIdAndDelete(id);

    if (!payout)
        throw new AppError(404, "PAYOUT_NOT_FOUND", `No payout with id ${id}`);

    return payout;
}

export async function listPayouts(filters: {
    status?: string;
    recipientId?: string;
    from?: Date;
    to?: Date;
    page: number;
    limit: number;
}) {
    const query: Record<string, any> = {};

    if (filters.status) query.status = filters.status;

    if (filters.recipientId) query.recipientId = filters.recipientId;

    if (filters.from || filters.to)
        query.createdAt = {
            ...(filters.from && { $gte: filters.from }),
            ...(filters.to && { $lte: filters.to }),
        };

    const [data, total] = await Promise.all([
        Payout.find(query)
            .sort({ createdAt: -1 })
            .skip((filters.page - 1) * filters.limit)
            .limit(filters.limit),
        Payout.countDocuments(query),
    ]);

    return { data, page: filters.page, limit: filters.limit, total };
}
