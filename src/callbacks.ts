import { Model } from "mongoose";
import { config } from "./config";
import { log } from "./logger";
import { Payment, Payout, PayoutDoc, PaymentDoc } from "./models";
import { hmacHex } from "./utils";

type Kind = "payment" | "payout";

function buildPayload(kind: Kind, doc: PayoutDoc | PaymentDoc) {
    const ok = doc.status === "SUCCESS";
    const common = {
        status: doc.status,
        amountKES: doc.amountKES,
        failureCode: ok ? undefined : doc.failureCode,
        failureReason: ok ? undefined : doc.failureReason,
        paidAt: doc.paidAt,
        timestamp: new Date().toISOString(),
    };

    return kind === "payment"
        ? {
              event: ok ? "payment.succeeded" : "payment.failed",
              paymentId: doc._id,
              paymentProcess: (doc as PaymentDoc).paymentProcess,
              ...common,
          }
        : {
              event: ok ? "payout.succeeded" : "payout.failed",
              payoutId: doc._id,
              recipientId: (doc as PayoutDoc).recipientId,
              ...common,
          };
}

async function deliver(
    model: Model<any>,
    kind: Kind,
    doc: PaymentDoc | PayoutDoc,
): Promise<void> {
    const ok = doc.status === "SUCCESS";
    if (!ok && doc.status !== "FAILED") return; // only terminal states are ever delivered

    const url: string | undefined = ok
        ? doc.successfulCallbackUrl
        : doc.failedCallbackUrl;

    if (!url) {
        await model.updateOne(
            { _id: doc._id },
            { $set: { "callback.state": "NONE" } },
        );
        return;
    }

    const body = JSON.stringify(buildPayload(kind, doc));
    let error: string | null = null;
    try {
        const res = await fetch(url, {
            method: "POST",
            redirect: "manual",
            headers: {
                "Content-Type": "application/json",
                "X-Signature": `sha256=${hmacHex("sha256", config.callbackSigningSecret, body)}`,
                "X-Event-Id": `${doc._id}:${doc.status}`,
            },
            body,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) error = `HTTP ${res.status}`;
    } catch (e) {
        error = (e as Error).message;
    }

    const attempts: number = doc.callback.attempts; // already incremented when claimed
    if (!error) {
        await model.updateOne(
            { _id: doc._id },
            {
                $set: {
                    "callback.state": "DELIVERED",
                    "callback.deliveredAt": new Date(),
                    "callback.lastError": null,
                },
            },
        );
        log.info("callback delivered", {
            kind,
            id: doc._id,
            status: doc.status,
        });
    } else if (attempts >= config.callbacks.maxAttempts) {
        await model.updateOne(
            { _id: doc._id },
            {
                $set: {
                    "callback.state": "GAVE_UP",
                    "callback.lastError": error,
                },
            },
        );
        log.error("callback gave up", { kind, id: doc._id, error });
    } else {
        const delay = Math.min(5_000 * 2 ** attempts, 3_600_000);
        await model.updateOne(
            { _id: doc._id },
            {
                $set: {
                    "callback.lastError": error,
                    "callback.nextAttemptAt": new Date(Date.now() + delay),
                },
            },
        );
        log.warn("callback failed, will retry", {
            kind,
            id: doc._id,
            attempts,
            error,
        });
    }
}

async function dispatch(model: Model<any>, kind: Kind): Promise<void> {
    for (let i = 0; i < config.workers.batchSize; i++) {
        // Claim with a lease so several instances never deliver the same callback at once.
        const doc = await model.findOneAndUpdate(
            {
                "callback.state": "PENDING",
                "callback.nextAttemptAt": { $lte: new Date() },
            },
            {
                $set: {
                    "callback.nextAttemptAt": new Date(
                        Date.now() + config.workers.leaseMs,
                    ),
                },
                $inc: { "callback.attempts": 1 },
            },
            { new: true },
        );
        if (!doc) return;
        await deliver(model, kind, doc);
    }
}

export async function dispatchDueCallbacks(): Promise<void> {
    await dispatch(Payment as Model<any>, "payment");
    await dispatch(Payout as Model<any>, "payout");
}
