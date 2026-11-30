import { config } from "./config";

export class PaystackError extends Error {
    constructor(
        public httpStatus: number | null,
        message: string,
        public body?: unknown,
    ) {
        super(message);
    }
    /** True when Paystack clearly refused the request, so nothing was created on their side. */
    get isDefinitive(): boolean {
        const s = this.httpStatus;
        return s !== null && s >= 400 && s < 500 && s !== 408 && s !== 429;
    }
}

async function request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
): Promise<any> {
    let res: Response;

    try {
        res = await fetch(`${config.paystackBaseUrl}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${config.paystackSecretKey}`,
                "Content-Type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
    } catch (e) {
        throw new PaystackError(
            null,
            `Network error calling Paystack: ${(e as Error).message}`,
        );
    }

    const json: any = await res.json().catch(() => null);

    if (!res.ok || !json || json.status === false) {
        throw new PaystackError(
            res.ok ? 400 : res.status,
            json?.message ?? res.statusText,
            json,
        );
    }

    return json.data;
}

export const paystack = {
    // --- collections ---
    charge: (body: unknown) => request("POST", "/charge", body),
    initializeTransaction: (body: unknown) =>
        request("POST", "/transaction/initialize", body),
    verifyTransaction: (ref: string) =>
        request("GET", `/transaction/verify/${encodeURIComponent(ref)}`),
    // --- disbursements ---
    createRecipient: (body: unknown) =>
        request("POST", "/transferrecipient", body),
    initiateTransfer: (body: unknown) => request("POST", "/transfer", body),
    finalizeTransfer: (transfer_code: string, otp: string) =>
        request("POST", "/transfer/finalize_transfer", { transfer_code, otp }),
    verifyTransfer: (ref: string) =>
        request("GET", `/transfer/verify/${encodeURIComponent(ref)}`),
    listBanks: () => request("GET", "/bank?country=kenya&perPage=1000"),
};
