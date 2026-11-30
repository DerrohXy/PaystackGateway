import { randomUUID } from "node:crypto";
import { Schema, model } from "mongoose";

export type PaymentProcess =
    | "BANK_TRANSFER"
    | "CARD"
    | "MPESA_EXPRESS"
    | "AIRTEL_MONEY_EXPRESS"
    | "MPESA_BUSINESS";
export type PaymentStatus = "PENDING" | "SUCCESS" | "FAILED";
export type PayoutProcess =
    | "BANK_ACCOUNT"
    | "MPESA_ACCOUNT"
    | "MPESA_BUSINESS_ACCOUNT";
export type PayoutStatus = "PENDING" | "AWAITING_OTP" | "SUCCESS" | "FAILED";

export interface CallbackState {
    state: "NONE" | "PENDING" | "DELIVERED" | "GAVE_UP";
    attempts: number;
    nextAttemptAt?: Date | null;
    lastError?: string;
    deliveredAt?: Date;
}
export interface VerificationState {
    attempts: number;
    nextVerifyAt?: Date | null;
    lastCheckedAt?: Date;
}

export interface PaymentDoc {
    _id: string;
    idempotencyKey?: string;
    paymentProcess: PaymentProcess;
    status: PaymentStatus;
    amountKES: number;
    amountMinor: number;
    currency: "KES";
    mpesaNumber?: string;
    airtelMoneyNumber?: string;
    businessMode?: "PAYBILL" | "TILL";
    tillNumber?: string;
    customerEmail: string;
    redirectUrl?: string;
    successfulCallbackUrl: string;
    failedCallbackUrl: string;
    /** What the end user must see / do next (redirect URL, account number, "check your phone" ...). */
    instructions?: Record<string, unknown>;
    failureCode?: string;
    failureReason?: string;
    paidAt?: Date;
    expiresAt: Date;
    needsReview?: boolean;
    metadata?: Record<string, unknown>;
    /** Internal Paystack data - never returned by the API. */
    provider: { reference: string; accessCode?: string; raw?: unknown };
    callback: CallbackState;
    verification: VerificationState;
    createdAt: Date;
    updatedAt: Date;
}

export interface RecipientDoc {
    _id: string;
    idempotencyKey?: string;
    payoutProcess: PayoutProcess;
    recipientName: string;
    accountNumber: string;
    bankCode: string;
    businessType?: "PAYBILL" | "TILL";
    accountReference?: string;
    email?: string;
    currency: "KES";
    metadata?: Record<string, unknown>;
    provider: { recipientCode: string; raw?: unknown };
    createdAt: Date;
    updatedAt: Date;
}

export interface PayoutDoc {
    _id: string;
    idempotencyKey?: string;
    recipientId: string;
    payoutProcess: PayoutProcess;
    status: PayoutStatus;
    amountKES: number;
    amountMinor: number;
    currency: "KES";
    reason?: string;
    accountReference?: string;
    successfulCallbackUrl: string;
    failedCallbackUrl: string;
    failureCode?: string;
    failureReason?: string;
    paidAt?: Date;
    needsReview?: boolean;
    metadata?: Record<string, unknown>;
    provider: { reference: string; transferCode?: string; raw?: unknown };
    callback: CallbackState;
    verification: VerificationState;
    createdAt: Date;
    updatedAt: Date;
}

const callbackSchema = new Schema(
    {
        state: {
            type: String,
            enum: ["NONE", "PENDING", "DELIVERED", "GAVE_UP"],
            default: "NONE",
        },
        attempts: { type: Number, default: 0 },
        nextAttemptAt: Date,
        lastError: String,
        deliveredAt: Date,
    },
    { _id: false },
);

const verificationSchema = new Schema(
    {
        attempts: { type: Number, default: 0 },
        nextVerifyAt: Date,
        lastCheckedAt: Date,
    },
    { _id: false },
);

const jsonOpts = {
    versionKey: false,
    transform: (_doc: unknown, ret: any) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.provider; // Paystack internals stay inside the service
        delete ret.verification;
        return ret;
    },
};

const idField = { type: String, default: () => randomUUID() };

const uniqueIdem = {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
};

// ---------- Payment ----------
const paymentSchema = new Schema<PaymentDoc>(
    {
        _id: idField,
        idempotencyKey: String,
        paymentProcess: {
            type: String,
            required: true,
            enum: [
                "BANK_TRANSFER",
                "CARD",
                "MPESA_EXPRESS",
                "AIRTEL_MONEY_EXPRESS",
                "MPESA_BUSINESS",
            ],
        },
        status: {
            type: String,
            enum: ["PENDING", "SUCCESS", "FAILED"],
            default: "PENDING",
        },
        amountKES: { type: Number, required: true },
        amountMinor: { type: Number, required: true },
        currency: { type: String, default: "KES" },
        mpesaNumber: String,
        airtelMoneyNumber: String,
        businessMode: String,
        tillNumber: String,
        customerEmail: { type: String, required: true },
        redirectUrl: String,
        successfulCallbackUrl: { type: String, required: true },
        failedCallbackUrl: { type: String, required: true },
        instructions: Schema.Types.Mixed,
        failureCode: String,
        failureReason: String,
        paidAt: Date,
        expiresAt: { type: Date, required: true },
        needsReview: Boolean,
        metadata: Schema.Types.Mixed,
        provider: {
            reference: { type: String, required: true },
            accessCode: String,
            raw: Schema.Types.Mixed,
        },
        callback: { type: callbackSchema, default: () => ({}) },
        verification: { type: verificationSchema, default: () => ({}) },
    },
    { timestamps: true, toJSON: jsonOpts },
);

paymentSchema.index({ idempotencyKey: 1 }, uniqueIdem);
paymentSchema.index({ "provider.reference": 1 }, { unique: true });
paymentSchema.index({ status: 1, "verification.nextVerifyAt": 1 });
paymentSchema.index({ "callback.state": 1, "callback.nextAttemptAt": 1 });
paymentSchema.index({ createdAt: -1 });

// ---------- Recipient ----------
const recipientSchema = new Schema<RecipientDoc>(
    {
        _id: idField,
        idempotencyKey: String,
        payoutProcess: {
            type: String,
            required: true,
            enum: ["BANK_ACCOUNT", "MPESA_ACCOUNT", "MPESA_BUSINESS_ACCOUNT"],
        },
        recipientName: { type: String, required: true },
        accountNumber: { type: String, required: true },
        bankCode: { type: String, required: true },
        businessType: String,
        accountReference: String,
        email: String,
        currency: { type: String, default: "KES" },
        metadata: Schema.Types.Mixed,
        provider: {
            recipientCode: { type: String, required: true },
            raw: Schema.Types.Mixed,
        },
    },
    { timestamps: true, toJSON: jsonOpts },
);

recipientSchema.index({ idempotencyKey: 1 }, uniqueIdem);
recipientSchema.index({ payoutProcess: 1, accountNumber: 1 });

// ---------- Payout ----------
const payoutSchema = new Schema<PayoutDoc>(
    {
        _id: idField,
        idempotencyKey: String,
        recipientId: { type: String, required: true, index: true },
        payoutProcess: { type: String, required: true },
        status: {
            type: String,
            enum: ["PENDING", "AWAITING_OTP", "SUCCESS", "FAILED"],
            default: "PENDING",
        },
        amountKES: { type: Number, required: true },
        amountMinor: { type: Number, required: true },
        currency: { type: String, default: "KES" },
        reason: String,
        accountReference: String,
        successfulCallbackUrl: { type: String, required: true },
        failedCallbackUrl: { type: String, required: true },
        failureCode: String,
        failureReason: String,
        paidAt: Date,
        needsReview: Boolean,
        metadata: Schema.Types.Mixed,
        provider: {
            reference: { type: String, required: true },
            transferCode: String,
            raw: Schema.Types.Mixed,
        },
        callback: { type: callbackSchema, default: () => ({}) },
        verification: { type: verificationSchema, default: () => ({}) },
    },
    { timestamps: true, toJSON: jsonOpts },
);

payoutSchema.index({ idempotencyKey: 1 }, uniqueIdem);
payoutSchema.index({ "provider.reference": 1 }, { unique: true });
payoutSchema.index({ status: 1, "verification.nextVerifyAt": 1 });
payoutSchema.index({ "callback.state": 1, "callback.nextAttemptAt": 1 });
payoutSchema.index({ createdAt: -1 });

export const Payment = model<PaymentDoc>("Payment", paymentSchema);

export const Recipient = model<RecipientDoc>("Recipient", recipientSchema);

export const Payout = model<PayoutDoc>("Payout", payoutSchema);
