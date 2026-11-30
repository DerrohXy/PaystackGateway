function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required environment variable ${name}`);
    return v;
}

const num = (name: string, def: number) =>
    process.env[name] ? Number(process.env[name]) : def;

const list = (name: string) =>
    (process.env[name] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

export const config = {
    port: num("PORT", 3000),
    mongoUri: required("MONGODB_URI"),
    paystackSecretKey: required("PAYSTACK_SECRET_KEY"),
    paystackBaseUrl: process.env.PAYSTACK_BASE_URL ?? "https://api.paystack.co",
    apiKeys: list("SERVICE_API_KEYS"),
    callbackSigningSecret: required("CALLBACK_SIGNING_SECRET"),
    callbackAllowedHosts: list("CALLBACK_ALLOWED_HOSTS"),
    defaultCustomerEmail:
        process.env.DEFAULT_CUSTOMER_EMAIL ?? "customer@example.com",
    expiryMinutes: {
        express: num("EXPIRY_MIN_EXPRESS", 10),
        card: num("EXPIRY_MIN_CARD", 60),
        bankTransfer: num("EXPIRY_MIN_BANK_TRANSFER", 120),
        paybill: num("EXPIRY_MIN_PAYBILL", 120),
    },
    workers: {
        enabled: process.env.RUN_WORKERS !== "false",
        tickMs: num("WORKER_TICK_MS", 5_000),
        batchSize: num("WORKER_BATCH_SIZE", 20),
        leaseMs: num("WORKER_LEASE_MS", 60_000),
        maxVerifyDelayMs: num("MAX_VERIFY_DELAY_MS", 300_000),
    },
    callbacks: { maxAttempts: num("CALLBACK_MAX_ATTEMPTS", 8) },
};

if (config.apiKeys.length === 0)
    throw new Error("SERVICE_API_KEYS must contain at least one key");
