import { createHmac, timingSafeEqual } from "node:crypto";

/** Accepts 07xx / 01xx / 2547xx / +2547xx. Returns null if not a Kenyan mobile number. */
export function parseKePhone(
    raw: string,
): { intl: string; local: string } | null {
    const s = raw.replace(/[\s\-()]/g, "").replace(/^\+/, "");
    const m = /^(?:254|0)?([17]\d{8})$/.exec(s);
    return m ? { intl: `+254${m[1]}`, local: `0${m[1]}` } : null;
}

export const toMinor = (kes: number) => Math.round(kes * 100);

export function hmacHex(
    algo: "sha256" | "sha512",
    secret: string,
    payload: string | Buffer,
): string {
    return createHmac(algo, secret).update(payload).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** Exponential backoff for re-verification: ~16s, 26s, 41s ... capped. */
export function backoffMs(attempts: number, capMs: number): number {
    return Math.min(10_000 * Math.pow(1.6, Math.max(attempts, 1)), capMs);
}

export const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);
