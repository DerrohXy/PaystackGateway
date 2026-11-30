import {
    NextFunction,
    Request,
    RequestHandler,
    Response,
    Router,
} from "express";
import { z } from "zod";
import { config } from "./config";
import { AppError } from "./errors";
import {
    createPayment,
    deletePayment,
    getPayment,
    listPayments,
    reconcilePayment,
} from "./paymentService";
import {
    createPayout,
    createRecipient,
    deletePayout,
    deleteRecipient,
    finalizePayoutOtp,
    getPayout,
    getRecipient,
    listPayouts,
    listRecipients,
    reconcilePayout,
} from "./payoutService";
import { paystack } from "./paystack";
import { parseKePhone, safeEqual } from "./utils";

const handler =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
        fn(req, res).catch(next);
    };

export function requireApiKey(
    req: Request,
    _res: Response,
    next: NextFunction,
) {
    const key = req.get("x-api-key") ?? "";
    if (config.apiKeys.some((k) => safeEqual(k, key))) return next();
    next(new AppError(401, "UNAUTHORIZED", "Invalid or missing x-api-key"));
}

// ------------------------------------------------------------------ schemas
const callbackUrl = z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL")
    .refine(
        (u) =>
            config.callbackAllowedHosts.length === 0 ||
            config.callbackAllowedHosts.includes(new URL(u).host),
        "callback host is not in CALLBACK_ALLOWED_HOSTS",
    );

const amountKES = z
    .number()
    .positive()
    .max(50_000_000)
    .refine(
        (n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6,
        "at most 2 decimal places",
    );

const metadata = z.record(z.any()).optional();

const paging = {
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
};

const createPaymentSchema = z
    .object({
        paymentProcess: z.enum([
            "BANK_TRANSFER",
            "CARD",
            "MPESA_EXPRESS",
            "AIRTEL_MONEY_EXPRESS",
            "MPESA_BUSINESS",
        ]),
        amountKES,
        mpesaNumber: z.string().optional(),
        airtelMoneyNumber: z.string().optional(),
        businessMode: z.enum(["PAYBILL", "TILL"]).optional(),
        tillNumber: z
            .string()
            .regex(/^\d{5,10}$/)
            .optional(),
        customerEmail: z.string().email().optional(),
        redirectUrl: z.string().url().optional(),
        successfulCallbackUrl: callbackUrl,
        failedCallbackUrl: callbackUrl,
        metadata,
    })
    .superRefine((v, ctx) => {
        const bad = (path: string, message: string) =>
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [path],
                message,
            });
        switch (v.paymentProcess) {
            case "MPESA_EXPRESS":
                if (!v.mpesaNumber || !parseKePhone(v.mpesaNumber))
                    bad("mpesaNumber", "valid Kenyan phone number required");
                if (v.amountKES > 150_000)
                    bad(
                        "amountKES",
                        "M-PESA payments are limited to KES 150,000",
                    );
                break;
            case "AIRTEL_MONEY_EXPRESS":
                if (!v.airtelMoneyNumber || !parseKePhone(v.airtelMoneyNumber))
                    bad(
                        "airtelMoneyNumber",
                        "valid Kenyan phone number required",
                    );
                break;
            case "MPESA_BUSINESS":
                if (v.businessMode === "TILL" && !v.tillNumber)
                    bad("tillNumber", "required when businessMode is TILL");
                break;
        }
    });

const createRecipientSchema = z
    .object({
        payoutProcess: z.enum([
            "BANK_ACCOUNT",
            "MPESA_ACCOUNT",
            "MPESA_BUSINESS_ACCOUNT",
        ]),
        recipientName: z.string().trim().min(2).max(100),
        accountNumber: z.string().trim().min(3).max(30),
        bankCode: z.string().trim().optional(),
        businessType: z.enum(["PAYBILL", "TILL"]).optional(),
        accountReference: z.string().trim().max(50).optional(),
        email: z.string().email().optional(),
        metadata,
    })
    .superRefine((v, ctx) => {
        const bad = (path: string, message: string) =>
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [path],
                message,
            });
        if (v.payoutProcess === "BANK_ACCOUNT" && !v.bankCode)
            bad("bankCode", "required for BANK_ACCOUNT (see GET /v1/banks)");
        if (
            v.payoutProcess === "MPESA_ACCOUNT" &&
            !parseKePhone(v.accountNumber)
        )
            bad("accountNumber", "valid Kenyan phone number required");
        if (v.payoutProcess === "MPESA_BUSINESS_ACCOUNT") {
            if (!v.businessType)
                bad("businessType", "PAYBILL or TILL required");
            if (!/^\d{5,10}$/.test(v.accountNumber))
                bad("accountNumber", "paybill/till number must be 5-10 digits");
        }
    });

const createPayoutSchema = z.object({
    recipientId: z.string().min(1),
    amountKES,
    reason: z.string().max(200).optional(),
    accountReference: z.string().max(50).optional(),
    successfulCallbackUrl: callbackUrl,
    failedCallbackUrl: callbackUrl,
    metadata,
});

const dateQ = z.coerce.date().optional();

const listPaymentsQ = z.object({
    status: z.enum(["PENDING", "SUCCESS", "FAILED"]).optional(),
    paymentProcess: z
        .enum([
            "BANK_TRANSFER",
            "CARD",
            "MPESA_EXPRESS",
            "AIRTEL_MONEY_EXPRESS",
            "MPESA_BUSINESS",
        ])
        .optional(),
    mpesaNumber: z.string().optional(),
    airtelMoneyNumber: z.string().optional(),
    from: dateQ,
    to: dateQ,
    ...paging,
});

const listPayoutsQ = z.object({
    status: z.enum(["PENDING", "AWAITING_OTP", "SUCCESS", "FAILED"]).optional(),
    recipientId: z.string().optional(),
    from: dateQ,
    to: dateQ,
    ...paging,
});

const listRecipientsQ = z.object({
    payoutProcess: z
        .enum(["BANK_ACCOUNT", "MPESA_ACCOUNT", "MPESA_BUSINESS_ACCOUNT"])
        .optional(),
    accountNumber: z.string().optional(),
    ...paging,
});

// ------------------------------------------------------------------- routes
export const api = Router();

// Payments
api.post(
    "/payments",
    handler(async (req, res) => {
        const { payment, created } = await createPayment(
            createPaymentSchema.parse(req.body),
            req.get("idempotency-key"),
        );

        res.status(created ? 201 : 200).json(payment);
    }),
);

api.get(
    "/payments",
    handler(async (req, res) => {
        res.json(await listPayments(listPaymentsQ.parse(req.query)));
    }),
);

api.get(
    "/payments/:id",
    handler(async (req, res) => {
        let p = await getPayment(req.params.id);

        if (req.query.refresh === "true" && p.status === "PENDING")
            p = (await reconcilePayment(p._id)) ?? p;

        res.json(p);
    }),
);

api.delete(
    "/payments/:id",
    handler(async (req, res) => {
        let p = await deletePayment(req.params.id);
        res.json(p);
    }),
);

// Recipients
api.post(
    "/recipients",
    handler(async (req, res) => {
        const { recipient, created } = await createRecipient(
            createRecipientSchema.parse(req.body),
            req.get("idempotency-key"),
        );

        res.status(created ? 201 : 200).json(recipient);
    }),
);

api.get(
    "/recipients",
    handler(async (req, res) => {
        res.json(await listRecipients(listRecipientsQ.parse(req.query)));
    }),
);

api.get(
    "/recipients/:id",
    handler(async (req, res) => {
        res.json(await getRecipient(req.params.id));
    }),
);

api.delete(
    "/recipients/:id",
    handler(async (req, res) => {
        let p = await deleteRecipient(req.params.id);
        res.json(p);
    }),
);

// Payouts
api.post(
    "/payouts",
    handler(async (req, res) => {
        const { payout, created } = await createPayout(
            createPayoutSchema.parse(req.body),
            req.get("idempotency-key"),
        );
        res.status(created ? 201 : 200).json(payout);
    }),
);

api.get(
    "/payouts",
    handler(async (req, res) => {
        res.json(await listPayouts(listPayoutsQ.parse(req.query)));
    }),
);

api.get(
    "/payouts/:id",
    handler(async (req, res) => {
        let p = await getPayout(req.params.id);
        if (req.query.refresh === "true" && p.status === "PENDING")
            p = (await reconcilePayout(p._id)) ?? p;
        res.json(p);
    }),
);

api.delete(
    "/payouts/:id",
    handler(async (req, res) => {
        let p = await deletePayout(req.params.id);
        res.json(p);
    }),
);

api.post(
    "/payouts/:id/finalize-otp",
    handler(async (req, res) => {
        const { otp } = z
            .object({ otp: z.string().min(4).max(10) })
            .parse(req.body);
        res.json(await finalizePayoutOtp(req.params.id, otp));
    }),
);

// Helper: bank codes for BANK_ACCOUNT recipients
api.get(
    "/banks",
    handler(async (_req, res) => {
        const banks: any[] = await paystack.listBanks();
        res.json(
            banks.map((b) => ({ name: b.name, code: b.code, slug: b.slug })),
        );
    }),
);
