import { randomUUID } from "node:crypto";
import { config } from "./config";
import { AppError } from "./errors";
import { log } from "./logger";
import { Payment, PaymentProcess } from "./models";
import { paystack, PaystackError } from "./paystack";
import { backoffMs, minutesFromNow, parseKePhone, toMinor } from "./utils";

export interface CreatePaymentInput {
    paymentProcess: PaymentProcess;
    amountKES: number;
    mpesaNumber?: string;
    airtelMoneyNumber?: string;
    /** MPESA_BUSINESS only. PAYBILL (default): customer pays Paystack's paybill. TILL: prompt a payer's till. */
    businessMode?: "PAYBILL" | "TILL";
    tillNumber?: string;
    customerEmail?: string;
    /** CARD only: where Paystack sends the customer after checkout. */
    redirectUrl?: string;
    successfulCallbackUrl: string;
    failedCallbackUrl: string;
    metadata?: Record<string, unknown>;
}

function expiryFor(paymentData: CreatePaymentInput): Date {
    const m = config.expiryMinutes;
    if (paymentData.paymentProcess === "CARD") return minutesFromNow(m.card);
    if (paymentData.paymentProcess === "BANK_TRANSFER")
        return minutesFromNow(m.bankTransfer);

    if (
        paymentData.paymentProcess === "MPESA_BUSINESS" &&
        (paymentData.businessMode ?? "PAYBILL") === "PAYBILL"
    )
        return minutesFromNow(m.paybill);

    return minutesFromNow(m.express);
}

export async function createPayment(
    paymentData: CreatePaymentInput,
    idempotencyKey?: string,
) {
    if (idempotencyKey) {
        const existing = await Payment.findOne({ idempotencyKey });
        if (existing) return { payment: existing, created: false };
    }

    const id = randomUUID();
    const businessMode =
        paymentData.paymentProcess === "MPESA_BUSINESS"
            ? (paymentData.businessMode ?? "PAYBILL")
            : undefined;

    try {
        // Persist BEFORE calling Paystack so a fast webhook can always find the record.
        await Payment.create({
            _id: id,
            idempotencyKey,
            paymentProcess: paymentData.paymentProcess,
            status: "PENDING",
            amountKES: paymentData.amountKES,
            amountMinor: toMinor(paymentData.amountKES),
            currency: "KES",
            mpesaNumber: paymentData.mpesaNumber
                ? parseKePhone(paymentData.mpesaNumber)?.intl
                : undefined,
            airtelMoneyNumber: paymentData.airtelMoneyNumber
                ? parseKePhone(paymentData.airtelMoneyNumber)?.intl
                : undefined,
            businessMode,
            tillNumber: paymentData.tillNumber,
            customerEmail:
                paymentData.customerEmail ?? config.defaultCustomerEmail,
            redirectUrl: paymentData.redirectUrl,
            successfulCallbackUrl: paymentData.successfulCallbackUrl,
            failedCallbackUrl: paymentData.failedCallbackUrl,
            metadata: paymentData.metadata,
            expiresAt: expiryFor(paymentData),
            provider: { reference: `pay_${id}` },
            verification: {
                attempts: 0,
                nextVerifyAt: new Date(Date.now() + 30_000),
            },
        });
    } catch (e: any) {
        if (e?.code === 11000 && idempotencyKey) {
            const existing = await Payment.findOne({ idempotencyKey });
            if (existing) return { payment: existing, created: false };
        }
        throw e;
    }

    await startCharge(id);
    return { payment: (await Payment.findById(id))!, created: true };
}

async function startCharge(paymentId: string): Promise<void> {
    const payment = (await Payment.findById(paymentId))!;
    const base = {
        email: payment.customerEmail,
        amount: payment.amountMinor,
        currency: "KES",
        reference: payment.provider.reference,
        metadata: { paymentId: payment._id },
    };

    try {
        let apiResponse: any;
        let instructions: Record<string, unknown> = {};

        switch (payment.paymentProcess) {
            case "CARD":
                apiResponse = await paystack.initializeTransaction({
                    ...base,
                    channels: ["card"],
                    ...(payment.redirectUrl
                        ? { callback_url: payment.redirectUrl }
                        : {}),
                });
                instructions = {
                    type: "REDIRECT",
                    authorizationUrl: apiResponse.authorization_url,
                    accessCode: apiResponse.access_code,
                };

                break;

            case "BANK_TRANSFER":
                // TODO : Confirm "bank_transfer" payload fields
                apiResponse = await paystack.charge({
                    ...base,
                    bank_transfer: {},
                });
                instructions = {
                    type: "BANK_TRANSFER",
                    bankName: apiResponse.bank?.name,
                    accountName: apiResponse.account_name,
                    accountNumber: apiResponse.account_number,
                    // Customer must use this as the transfer narration so Paystack can match the payment.
                    paymentReference:
                        apiResponse.transaction_reference ??
                        apiResponse.reference,
                    amountKES: payment.amountKES,
                    message: apiResponse.display_text,
                };

                break;

            case "MPESA_EXPRESS":
            case "AIRTEL_MONEY_EXPRESS": {
                const isMpesa = payment.paymentProcess === "MPESA_EXPRESS";
                apiResponse = await paystack.charge({
                    ...base,
                    mobile_money: {
                        phone: isMpesa
                            ? payment.mpesaNumber
                            : payment.airtelMoneyNumber,
                        provider: isMpesa ? "mpesa" : "atl",
                    },
                });
                instructions = {
                    type: "PROMPT_SENT",
                    message:
                        apiResponse.display_text ??
                        "Approve the payment prompt on your phone.",
                    expiresInSeconds: 180,
                };

                break;
            }

            case "MPESA_BUSINESS":
                if (payment.businessMode === "TILL") {
                    apiResponse = await paystack.charge({
                        ...base,
                        mobile_money: {
                            provider: "mptill",
                            account: payment.tillNumber,
                        },
                    });
                    instructions = {
                        type: "PROMPT_SENT",
                        message:
                            apiResponse.display_text ??
                            "The till owner must approve the prompt on their phone.",
                    };
                } else {
                    apiResponse = await paystack.charge({
                        ...base,
                        mobile_money: { provider: "mpesa_offline" },
                    });
                    instructions = {
                        type: "PAYBILL",
                        paybillNumber: apiResponse.account_number,
                        accountReference:
                            apiResponse.account_reference !== undefined
                                ? String(apiResponse.account_reference)
                                : undefined,
                        amountKES: payment.amountKES,
                        message:
                            "Pay the EXACT amount to this paybill using the account reference. Wrong amounts are rejected.",
                    };
                }

                break;
        }

        if (apiResponse?.status === "failed") {
            await finalizePayment(paymentId, "FAILED", {
                code: "PROVIDER_REJECTED",
                reason: apiResponse.message ?? "Charge failed",
            });

            return;
        }

        await Payment.updateOne(
            { _id: paymentId },
            {
                $set: {
                    instructions,
                    "provider.accessCode": apiResponse?.access_code,
                    "provider.raw": apiResponse,
                    "verification.nextVerifyAt": new Date(Date.now() + 10_000),
                },
            },
        );
    } catch (e) {
        if (e instanceof PaystackError && e.isDefinitive) {
            await finalizePayment(paymentId, "FAILED", {
                code: "PROVIDER_REJECTED",
                reason: e.message,
            });
        } else {
            // Unclear outcome (timeout / 5xx): leave PENDING. The verifier resolves it by reference or expiry.
            log.warn("charge outcome unclear, leaving PENDING", {
                paymentId: paymentId,
                error: (e as Error).message,
            });
        }
    }
}

/** Atomically moves PENDING -> terminal and queues the callback. Returns null if already finalized. */
export async function finalizePayment(
    id: string,
    outcome: "SUCCESS" | "FAILED",
    info: {
        code?: string;
        reason?: string;
        needsReview?: boolean;
        raw?: unknown;
    } = {},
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

    if (info.needsReview) set.needsReview = true;

    if (info.raw !== undefined) set["provider.raw"] = info.raw;

    const doc = await Payment.findOneAndUpdate(
        { _id: id, status: "PENDING" },
        { $set: set },
        { new: true },
    );
    if (doc)
        log.info("payment finalized", {
            paymentId: id,
            outcome,
            code: info.code,
        });

    return doc;
}

function mapChargeStatus(status: string): "SUCCESS" | "FAILED" | "PENDING" {
    if (status === "success") return "SUCCESS";
    if (status === "failed" || status === "reversed") return "FAILED";
    return "PENDING"; // abandoned / pending / ongoing / processing / queued -> keep waiting until expiry
}

/** Asks Paystack for the truth and applies it. Safe to call repeatedly and from anywhere. */
export async function reconcilePayment(id: string): Promise<any> {
    const payment = await Payment.findById(id);
    if (!payment) return null;

    let data: any = null;
    try {
        data = await paystack.verifyTransaction(payment.provider.reference);
    } catch (e) {
        if (!(e instanceof PaystackError)) throw e;

        log.warn("verify failed", {
            paymentId: id,
            status: e.httpStatus,
            error: e.message,
        });
    }

    if (data) {
        const outcome = mapChargeStatus(data.status);
        if (outcome === "SUCCESS") {
            if (payment.status === "PENDING") {
                if (
                    data.amount !== payment.amountMinor ||
                    data.currency !== "KES"
                ) {
                    return finalizePayment(id, "FAILED", {
                        code: "AMOUNT_MISMATCH",
                        reason: `Expected KES ${payment.amountMinor / 100}, provider reported ${data.currency} ${data.amount / 100}`,
                        needsReview: true,
                        raw: data,
                    });
                }

                return finalizePayment(id, "SUCCESS", { raw: data });
            }

            if (
                payment.status === "FAILED" &&
                payment.failureCode === "EXPIRED"
            ) {
                log.warn(
                    "LATE SUCCESS: money received for an expired payment - manual review needed",
                    { paymentId: id },
                );

                return finalizePayment(id, "SUCCESS", {
                    raw: data,
                    needsReview: true,
                    code: "LATE_SUCCESS",
                    reason: "Money received for an expired payment - manual review needed",
                });
            }

            return payment;
        }

        if (payment.status !== "PENDING") return payment;

        if (outcome === "FAILED") {
            return finalizePayment(id, "FAILED", {
                code: "PAYMENT_FAILED",
                reason:
                    data.gateway_response || data.message || "Payment failed",
                raw: data,
            });
        }
    }

    if (payment.status === "PENDING") {
        if (payment.expiresAt.getTime() < Date.now()) {
            return finalizePayment(id, "FAILED", {
                code: "EXPIRED",
                reason: "Payment was not completed before it expired",
            });
        }

        await Payment.updateOne(
            { _id: id, status: "PENDING" },
            {
                $set: {
                    "verification.nextVerifyAt": new Date(
                        Date.now() +
                            backoffMs(
                                payment.verification?.attempts ?? 1,
                                config.workers.maxVerifyDelayMs,
                            ),
                    ),
                },
            },
        );
    }

    return Payment.findById(id);
}

export async function getPayment(id: string) {
    const payment = await Payment.findById(id);

    if (!payment)
        throw new AppError(
            404,
            "PAYMENT_NOT_FOUND",
            `No payment with id ${id}`,
        );

    return payment;
}

export async function deletePayment(id: string) {
    const payment = await Payment.findByIdAndDelete(id);

    if (!payment)
        throw new AppError(
            404,
            "PAYMENT_NOT_FOUND",
            `No payment with id ${id}`,
        );

    return payment;
}

export interface PaymentFilters {
    status?: string;
    paymentProcess?: string;
    mpesaNumber?: string;
    airtelMoneyNumber?: string;
    from?: Date;
    to?: Date;
    page: number;
    limit: number;
}

export async function listPayments(filters: PaymentFilters) {
    const query: Record<string, any> = {};

    if (filters.status) query.status = filters.status;

    if (filters.paymentProcess) query.paymentProcess = filters.paymentProcess;

    if (filters.mpesaNumber)
        query.mpesaNumber =
            parseKePhone(filters.mpesaNumber)?.intl ?? filters.mpesaNumber;

    if (filters.airtelMoneyNumber)
        query.airtelMoneyNumber =
            parseKePhone(filters.airtelMoneyNumber)?.intl ??
            filters.airtelMoneyNumber;

    if (filters.from || filters.to)
        query.createdAt = {
            ...(filters.from && { $gte: filters.from }),
            ...(filters.to && { $lte: filters.to }),
        };

    const [data, total] = await Promise.all([
        Payment.find(query)
            .sort({ createdAt: -1 })
            .skip((filters.page - 1) * filters.limit)
            .limit(filters.limit),
        Payment.countDocuments(query),
    ]);

    return { data, page: filters.page, limit: filters.limit, total };
}
