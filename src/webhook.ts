import { Request, Response } from "express";
import { config } from "./config";
import { log } from "./logger";
import { Payment, Payout } from "./models";
import { finalizePayment, reconcilePayment } from "./paymentService";
import { reconcilePayout } from "./payoutService";
import { hmacHex, safeEqual } from "./utils";

async function processEvent(evt: any): Promise<void> {
    const ref: string | undefined = evt?.data?.reference;
    if (!ref) return;

    switch (evt.event) {
        case "charge.success":
        case "charge.failed": {
            const payment = await Payment.findOne(
                { "provider.reference": ref },
                { _id: 1 },
            );
            if (payment) await reconcilePayment(payment._id);

            break;
        }

        case "bank.transfer.rejected": {
            const payment = await Payment.findOne(
                { "provider.reference": ref },
                { _id: 1 },
            );
            if (payment)
                await finalizePayment(payment._id, "FAILED", {
                    code: "BANK_TRANSFER_REJECTED",
                    reason:
                        "Transfer rejected (wrong amount or flagged). " +
                        "Any funds are refunded automatically; start a new payment.",
                });

            break;
        }

        case "transfer.success":
        case "transfer.failed":
        case "transfer.reversed": {
            const payout = await Payout.findOne(
                { "provider.reference": ref },
                { _id: 1 },
            );
            if (payout) await reconcilePayout(payout._id);

            break;
        }

        default:
            log.info("ignored webhook event", { event: evt.event });
    }
}

export async function paystackWebhook(
    req: Request,
    res: Response,
): Promise<void> {
    const raw = req.body as Buffer;
    const sig = req.get("x-paystack-signature") ?? "";
    if (
        !Buffer.isBuffer(raw) ||
        !safeEqual(hmacHex("sha512", config.paystackSecretKey, raw), sig)
    ) {
        res.status(401).send("invalid signature");

        return;
    }
    let evt: any;

    try {
        evt = JSON.parse(raw.toString("utf8"));
    } catch {
        res.sendStatus(400);
        return;
    }

    try {
        await processEvent(evt);
        res.sendStatus(200);
    } catch (e) {
        log.error("webhook processing failed", {
            event: evt?.event,
            error: (e as Error).message,
        });
        res.sendStatus(500); // non-2xx makes Paystack retry
    }
}
