import { dispatchDueCallbacks } from "./callbacks";
import { config } from "./config";
import { log } from "./logger";
import { Payment, Payout } from "./models";
import { reconcilePayment } from "./paymentService";
import { reconcilePayout } from "./payoutService";

async function verifyDuePayments(): Promise<void> {
    for (let i = 0; i < config.workers.batchSize; i++) {
        const now = new Date();

        const doc = await Payment.findOneAndUpdate(
            { status: "PENDING", "verification.nextVerifyAt": { $lte: now } },
            {
                $set: {
                    "verification.nextVerifyAt": new Date(
                        now.getTime() + config.workers.leaseMs,
                    ),
                    "verification.lastCheckedAt": now,
                },
                $inc: { "verification.attempts": 1 },
            },
            { new: true, sort: { "verification.nextVerifyAt": 1 } },
        );

        if (!doc) return;

        try {
            await reconcilePayment(doc._id);
        } catch (e) {
            log.error("payment reconcile threw", {
                paymentId: doc._id,
                error: (e as Error).message,
            });
        }
    }
}

async function verifyDuePayouts(): Promise<void> {
    for (let i = 0; i < config.workers.batchSize; i++) {
        const now = new Date();

        const doc = await Payout.findOneAndUpdate(
            { status: "PENDING", "verification.nextVerifyAt": { $lte: now } },
            {
                $set: {
                    "verification.nextVerifyAt": new Date(
                        now.getTime() + config.workers.leaseMs,
                    ),
                    "verification.lastCheckedAt": now,
                },
                $inc: { "verification.attempts": 1 },
            },
            { new: true, sort: { "verification.nextVerifyAt": 1 } },
        );

        if (!doc) return;

        try {
            await reconcilePayout(doc._id);
        } catch (e) {
            log.error("payout reconcile threw", {
                payoutId: doc._id,
                error: (e as Error).message,
            });
        }
    }
}

export function startWorkers(): () => void {
    let stopped = false;

    const loop = (name: string, fn: () => Promise<void>) => {
        const tick = async () => {
            if (stopped) return;

            try {
                await fn();
            } catch (e) {
                log.error(`worker ${name} crashed`, {
                    error: (e as Error).message,
                });
            } finally {
                if (!stopped) setTimeout(tick, config.workers.tickMs);
                // sequential: a run never overlaps itself
            }
        };

        setTimeout(tick, config.workers.tickMs);
        log.info("worker started", { name });
    };

    loop("payment-verifier", verifyDuePayments);
    loop("payout-verifier", verifyDuePayouts);
    loop("callback-dispatcher", dispatchDueCallbacks);

    return () => {
        stopped = true;
    };
}
