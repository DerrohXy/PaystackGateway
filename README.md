# Paystack Gateway Service (Kenya)

Node 22 + TypeScript + Express + MongoDB. Wraps Paystack collections (card, PesaLink bank transfer, M-PESA, Airtel Money)
and disbursements (bank, M-PESA wallet, Paybill/Till) behind one small API. Callers only ever see **your own ids**;
Paystack references, access codes and recipient codes are stored internally and never returned.

## Run

```bash
cp .env.example .env        # fill in PAYSTACK_SECRET_KEY, SERVICE_API_KEYS, CALLBACK_SIGNING_SECRET, MONGO_*
docker compose up -d --build
curl localhost:3000/health
```

Then in the Paystack dashboard set the **webhook URL** to `https://<your-public-host>/webhooks/paystack`
(use a tunnel such as ngrok/cloudflared for local testing). Local dev without Docker: `npm i && npm run dev`.

## Architecture

```
caller ──x-api-key──▶ /v1/*  ──▶ services ──▶ Paystack API
                                    │  ▲
Paystack ──webhook──▶ /webhooks/paystack (HMAC-SHA512 verified, then re-verifies via API)
                                    ▼
                                 MongoDB  ◀── background loops in the same process:
                                              • payment-verifier   (polls pending payments, backoff, expiry)
                                              • payout-verifier    (polls pending transfers)
                                              • callback-dispatcher(delivers your success/failed callbacks, retries)
```

- Every state change goes through one atomic `findOneAndUpdate({status: PENDING}) -> terminal`, so a webhook racing the
  poller can only finalize once, and the callback is queued in the same write.
- Webhooks are treated as a _hint_: the service always re-verifies with Paystack before marking SUCCESS.
- Workers claim rows with a lease, so you can run several instances. Set `RUN_WORKERS=false` on API-only instances.
- Money is stored as `amountKES` (for you) and `amountMinor` (cents, for Paystack); amounts are compared in minor units.

## Auth, idempotency

Send `x-api-key: <one of SERVICE_API_KEYS>`. Send an `Idempotency-Key` header on every POST that creates something
(payments, recipients, payouts); a repeat returns the original record with HTTP 200 instead of creating a duplicate.

## Endpoints (all under `/v1`, JSON)

| Method | Path                                                                               | Purpose                                           |
| ------ | ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| POST   | `/payments`                                                                        | Create payment                                    |
| GET    | `/payments/:id[?refresh=true]`                                                     | Fetch one (`refresh` forces a Paystack check)     |
| DELETE | `/payments/:id`                                                                    | Delete one                                        |
| GET    | `/payments?status&paymentProcess&mpesaNumber&airtelMoneyNumber&from&to&page&limit` | List                                              |
| POST   | `/recipients`                                                                      | Create payout recipient                           |
| GET    | `/recipients/:id`, `/recipients?payoutProcess&accountNumber&page&limit`            | Fetch / list                                      |
| DELETE | `/recipients/:id`                                                                  | Delete one                                        |
| POST   | `/payouts`                                                                         | Create payout                                     |
| GET    | `/payouts/:id[?refresh=true]`, `/payouts?status&recipientId&from&to&page&limit`    | Fetch / list                                      |
| POST   | `/payouts/:id/finalize-otp`                                                        | Only if OTP is enabled on your Paystack transfers |
| DELETE | `/payouts/:id`                                                                     | Delete one                                        |
| GET    | `/banks`                                                                           | Kenyan bank codes for `BANK_ACCOUNT` recipients   |

### Create payment

```jsonc
{
    "paymentProcess": "MPESA_EXPRESS", // BANK_TRANSFER | CARD | MPESA_EXPRESS | AIRTEL_MONEY_EXPRESS | MPESA_BUSINESS
    "amountKES": 1500,
    "mpesaNumber": "0712345678", // MPESA_EXPRESS      (or airtelMoneyNumber for AIRTEL_MONEY_EXPRESS)
    "successfulCallbackUrl": "https://app.example/hooks/paid",
    "failedCallbackUrl": "https://app.example/hooks/failed",
    // optional extras
    "customerEmail": "jane@example.com", // Paystack needs an email; DEFAULT_CUSTOMER_EMAIL is used if omitted
    "redirectUrl": "https://app.example/thanks", // CARD: where the customer lands after checkout
    "businessMode": "PAYBILL", // MPESA_BUSINESS: PAYBILL (default) | TILL
    "tillNumber": "123456", // required when businessMode = TILL
    "metadata": { "orderId": "A-1001" },
}
```

The response is your payment record. `instructions` tells your front end what to show:

| Process                              | `instructions`                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| CARD                                 | `{type:"REDIRECT", authorizationUrl, accessCode}`                                           |
| BANK_TRANSFER                        | `{type:"BANK_TRANSFER", bankName, accountName, accountNumber, paymentReference, amountKES}` |
| MPESA_EXPRESS / AIRTEL_MONEY_EXPRESS | `{type:"PROMPT_SENT", message, expiresInSeconds}`                                           |
| MPESA_BUSINESS (PAYBILL)             | `{type:"PAYBILL", paybillNumber, accountReference, amountKES}`                              |
| MPESA_BUSINESS (TILL)                | `{type:"PROMPT_SENT", message}`                                                             |

Status: `PENDING -> SUCCESS | FAILED`. `expiresAt` is returned; unpaid payments fail with `failureCode: "EXPIRED"`.
Other failure codes: `PROVIDER_REJECTED`, `PAYMENT_FAILED`, `BANK_TRANSFER_REJECTED`, `AMOUNT_MISMATCH`.

### Create recipient

```jsonc
{ "payoutProcess": "MPESA_ACCOUNT", "recipientName": "Wanjiru Kamau", "accountNumber": "0712345678" }
{ "payoutProcess": "BANK_ACCOUNT", "recipientName": "John Doe", "accountNumber": "0123456047456", "bankCode": "68" }
{ "payoutProcess": "MPESA_BUSINESS_ACCOUNT", "recipientName": "KPLC", "accountNumber": "888880",
  "businessType": "PAYBILL", "accountReference": "12345678" }   // or businessType "TILL"
```

Safaricom accounts cannot be name-resolved in Kenya: **confirm the number with the user before creating the recipient**.

### Create payout

```jsonc
{
    "recipientId": "<id from /recipients>",
    "amountKES": 1000,
    "reason": "Weekly bonus",
    "accountReference": "INV-77", // Paybill only; overrides the recipient default
    "successfulCallbackUrl": "...",
    "failedCallbackUrl": "...",
}
```

Status: `PENDING -> SUCCESS | FAILED` (`AWAITING_OTP` only if OTP is on). Limits: KES 150,000 to M-PESA wallets, KES 50,000,000 otherwise.
Failure codes: `PROVIDER_REJECTED` (e.g. insufficient balance), `TRANSFER_FAILED`, `REVERSED`, `NOT_FOUND_AT_PROVIDER`.

## Callbacks

`POST` to `successfulCallbackUrl` **only** on success, or `failedCallbackUrl` on failure:

```json
{
    "event": "payment.failed",
    "paymentId": "…",
    "paymentProcess": "CARD",
    "status": "FAILED",
    "amountKES": 500,
    "failureCode": "EXPIRED",
    "failureReason": "…",
    "timestamp": "…"
}
```

Payouts send `payout.succeeded` / `payout.failed` with `payoutId` and `recipientId`.
Headers: `X-Signature: sha256=<hmac of the raw body with CALLBACK_SIGNING_SECRET>`, `X-Event-Id`. Any 2xx = delivered;
otherwise retried with exponential backoff up to `CALLBACK_MAX_ATTEMPTS` (state `GAVE_UP` after that; visible in `callback`).
Delivery is at-least-once, so dedupe on `X-Event-Id`. Also note a payment/payout that fails _immediately_ at creation still
returns the record in the HTTP response **and** fires the failed callback.

## Records that need a human

`needsReview: true` is set when: money arrives after a payment expired, the paid amount differs from the requested amount,
or a successful payout is later reversed. These are logged at `error` level.
