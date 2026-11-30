import express, { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import { ZodError } from "zod";
import { config } from "./config";
import { AppError } from "./errors";
import { log } from "./logger";
import { Payment, Payout, Recipient } from "./models";
import { api, requireApiKey } from "./routes";
import { paystackWebhook } from "./webhook";
import { startWorkers } from "./workers";

function buildApp() {
    const app = express();
    app.disable("x-powered-by");

    app.get("/health", (_req, res) => {
        const ok = mongoose.connection.readyState === 1;
        res.status(ok ? 200 : 503).json({
            status: ok ? "ok" : "db_unavailable",
        });
    });

    // Must come BEFORE express.json(): the signature is computed over the raw bytes.
    app.post(
        "/webhooks/paystack",
        express.raw({ type: "*/*", limit: "1mb" }),
        (req, res) => {
            paystackWebhook(req, res).catch((e) => {
                log.error("webhook crashed", { error: (e as Error).message });
                if (!res.headersSent) res.sendStatus(500);
            });
        },
    );

    app.use("/v1", express.json({ limit: "100kb" }), requireApiKey, api);

    app.use((_req, res) =>
        res
            .status(404)
            .json({ error: { code: "NOT_FOUND", message: "Route not found" } }),
    );

    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
        if (err instanceof ZodError)
            return res.status(400).json({
                error: {
                    code: "VALIDATION_ERROR",
                    message: "Invalid request",
                    details: err.issues,
                },
            });

        if (err instanceof AppError)
            return res
                .status(err.status)
                .json({ error: { code: err.code, message: err.message } });

        if (err?.type === "entity.parse.failed")
            return res.status(400).json({
                error: {
                    code: "BAD_JSON",
                    message: "Body is not valid JSON",
                },
            });

        log.error("unhandled error", {
            error: err?.message,
            stack: err?.stack,
        });

        res.status(500).json({
            error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
        });
    });

    return app;
}

async function main() {
    await mongoose.connect(config.mongoUri);

    await Promise.all([Payment.init(), Recipient.init(), Payout.init()]); // make sure indexes exist
    log.info("mongo connected");

    const server = buildApp().listen(config.port, () =>
        log.info("listening", { port: config.port }),
    );

    const stopWorkers = config.workers.enabled
        ? startWorkers()
        : () => undefined;

    const shutdown = async (signal: string) => {
        log.info("shutting down", { signal });
        stopWorkers();
        server.close();
        await mongoose.disconnect();
        process.exit(0);
    };

    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
    log.error("fatal startup error", { error: (e as Error).message });
    process.exit(1);
});
