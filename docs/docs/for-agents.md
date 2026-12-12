# p-x402 for agents

> **p-x402** is x402 v2 with Pix: APIs charge per call in Brazilian reais and AI agents pay with Pix, no sign-up or API key. Open source, with TypeScript and Python SDKs. Start with the [quickstart (in Portuguese)](https://p-x402.com/docs/inicio-rapido/).

How an AI agent pays an API that uses p-x402, and how to sell through it. This page is self-contained. The full reference (in Portuguese) is [`protocolo.md`](https://p-x402.com/docs/protocolo.md); when they disagree, the test vectors in [`spec/test-vectors/`](https://p-x402.com/docs/test-vectors.md) win.

## In one paragraph

p-x402 is x402 version 2 with Pix (Brazil's instant payment system) as the payment rail. A paid endpoint answers `402 Payment Required` with a fresh Pix charge in the `PAYMENT-REQUIRED` header. You pay that charge, then repeat the same request with a `PAYMENT-SIGNATURE` header that names the paid charge. The server answers `200` with the resource and a `PAYMENT-RESPONSE` receipt. No account and no API key. Amounts are integer centavos as strings (`"500"` = R$ 5,00). Network `pix:br`, asset `BRL`, scheme `exact`.

## What is real today

- The protocol, the SDKs (TypeScript and Python) and the facilitator work and are tested.
- Payments have only been made in test mode: the in-memory mock PSP, or AbacatePay's test mode, where the payment is simulated. **No real-money payment has ever gone through p-x402.**
- It follows the x402 v2 headers and body formats, but nobody has tested it against the official x402 SDK.
- There is no payer that moves real money from a bank API. A real payment means a person pays the Pix code in a bank app (`terminalPayer` / `TerminalPayer` support that), or you write a payer for your own bank.
- Nothing is published to npm or PyPI. The SDKs run from a clone of https://github.com/IagoDantas/p-x402.

## Paying: the algorithm

1. **Send the request as usual.** If the answer is not `402`, you are done.
2. **Read `PAYMENT-REQUIRED`.** It is standard base64 (with `+`, `/`, `=`) of compact UTF-8 JSON. The 402 body holds the same JSON. If the header is missing, this is not an x402 402.
3. **Pick an entry** in `accepts` with `scheme: "exact"`, `network: "pix:br"`, `asset: "BRL"`. If there is none, stop.
4. **Check before paying.** Refuse if any check fails; nothing has been paid yet.
   - The response did not come through a redirect.
   - `accepts[i].extra.resourceUrl` equals `resource.url`, and its origin is the origin you requested.
   - `amount` is within your budget, per call and in total.
   - If you pay the BR Code (`extra.brCode`, the Pix "copy and paste" EMV string): its CRC is valid (tag 63, CRC16/CCITT-FALSE, polynomial 0x1021, initial value 0xFFFF, over the whole string up to and including `6304`) and its amount (tag 54, in reais, e.g. `5.00`) equals `amount` in centavos. Refuse dynamic codes (sub-tag 25, a location URL, inside the Pix merchant account template, tag 26) unless you check the amount the bank shows.
5. **Pay the Pix charge** before `extra.expiresAt`. Never pay more than `amount`.
6. **Build `PAYMENT-SIGNATURE`:** base64 of `{"x402Version": 2, "resource": <resource from the 402>, "accepted": <the chosen accepts entry, unchanged>, "payload": {"chargeId": <extra.chargeId>}}`. Keep it: it is a bearer proof of your payment.
7. **Repeat the original request** (same method, URL and body) with that header. Do not follow redirects with it.
8. **Read the answer:**
   - `200`: done. `PAYMENT-RESPONSE` decodes to `{"success": true, "transaction": <chargeId>, "network": "pix:br", "amount": "<centavos>"}`.
   - `402` whose `PAYMENT-RESPONSE` has `errorReason: "settlement_pending"`: the PSP has not confirmed yet. Wait `Retry-After` seconds (2 by default) and repeat step 7 with the **same** header. A paid charge stays usable for 24 hours, so keep trying for a while (the TypeScript SDK gives up after 10 minutes).
   - `402` with another `errorReason`: refused. See [Error codes](#error-codes). No new charge is offered in that answer; to pay again, go back to step 1 without the header.
   - `4xx`/`5xx` from the endpoint after a valid payment: nothing was settled. Repeat step 7 later with the same header; you will not pay twice.

Each paid charge unlocks exactly one successful request.

## A complete exchange

Captured from a real run of this repository with the mock PSP: the paid API on `http://localhost:4021`, the facilitator on `http://localhost:4020`. The BR Code is the mock's: a valid Pix code for R$ 5,00, but fictitious. Against the quickstart's stack the ids look like `pix_char_mock_3b5a7ed5_0001` (a random prefix per facilitator process) and `mimeType` is absent, because the quickstart route does not set it.

**Request 1**

```http
GET /relatorio HTTP/1.1
Host: localhost:4021
```

**Response 1**

```http
HTTP/1.1 402 Payment Required
Content-Type: application/json
PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJwYXltZW50X3JlcXVpcmVkIiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cDovL2xvY2FsaG9zdDo0MDIxL3JlbGF0b3JpbyIsImRlc2NyaXB0aW9uIjoiUmVsYXTDs3JpbyBkZSB2ZW5kYXMiLCJtaW1lVHlwZSI6ImFwcGxpY2F0aW9uL2pzb24ifSwiYWNjZXB0cyI6W3sic2NoZW1lIjoiZXhhY3QiLCJuZXR3b3JrIjoicGl4OmJyIiwiYW1vdW50IjoiNTAwIiwiYXNzZXQiOiJCUkwiLCJwYXlUbyI6ImxvamExIiwibWF4VGltZW91dFNlY29uZHMiOjMwMCwiZXh0cmEiOnsicGF5bWVudEZsb3ciOiJ1cGZyb250IiwiYXNzZXRUcmFuc2Zlck1ldGhvZCI6InBpeC1jaGFyZ2UiLCJwcm92aWRlciI6Im1vY2siLCJyZXNvdXJjZVVybCI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDAyMS9yZWxhdG9yaW8iLCJjaGFyZ2VJZCI6InBpeF9jaGFyX21vY2tfMDAwMSIsImJyQ29kZSI6IjAwMDIwMTAxMDIxMjI2NDUwMDE0YnIuZ292LmJjYi5waXgwMTIzbW9jay1waXhfY2hhcl9tb2NrXzAwMDE1MjA0MDAwMDUzMDM5ODY1NDA0NS4wMDU4MDJCUjU5MTFQLVg0MDIgTU9DSzYwMDlTQU8gUEFVTE82MjIyMDUxOHBpeF9jaGFyX21vY2tfMDAwMTYzMDQ4MUU3IiwiZXhwaXJlc0F0IjoiMjAyNi0xMS0zMFQxNzoyMjowMi4yNjRaIn19XX0=
```

`PAYMENT-REQUIRED` decoded (the body is the same JSON):

```json
{
  "x402Version": 2,
  "error": "payment_required",
  "resource": {
    "url": "http://localhost:4021/relatorio",
    "description": "Relatório de vendas",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "pix:br",
      "amount": "500",
      "asset": "BRL",
      "payTo": "loja1",
      "maxTimeoutSeconds": 300,
      "extra": {
        "paymentFlow": "upfront",
        "assetTransferMethod": "pix-charge",
        "provider": "mock",
        "resourceUrl": "http://localhost:4021/relatorio",
        "chargeId": "pix_char_mock_0001",
        "brCode": "00020101021226450014br.gov.bcb.pix0123mock-pix_char_mock_000152040000530398654045.005802BR5911P-X402 MOCK6009SAO PAULO62220518pix_char_mock_0001630481E7",
        "expiresAt": "2026-11-30T17:22:02.264Z"
      }
    }
  ]
}
```

**Payment.** The agent pays charge `pix_char_mock_0001` (R$ 5,00). In this run the payer called the test-only route `POST http://localhost:4020/dev/charges/pix_char_mock_0001/simulate-payment`.

**Request 2**

```http
GET /relatorio HTTP/1.1
Host: localhost:4021
PAYMENT-SIGNATURE: eyJ4NDAyVmVyc2lvbiI6MiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cDovL2xvY2FsaG9zdDo0MDIxL3JlbGF0b3JpbyIsImRlc2NyaXB0aW9uIjoiUmVsYXTDs3JpbyBkZSB2ZW5kYXMiLCJtaW1lVHlwZSI6ImFwcGxpY2F0aW9uL2pzb24ifSwiYWNjZXB0ZWQiOnsic2NoZW1lIjoiZXhhY3QiLCJuZXR3b3JrIjoicGl4OmJyIiwiYW1vdW50IjoiNTAwIiwiYXNzZXQiOiJCUkwiLCJwYXlUbyI6ImxvamExIiwibWF4VGltZW91dFNlY29uZHMiOjMwMCwiZXh0cmEiOnsicGF5bWVudEZsb3ciOiJ1cGZyb250IiwiYXNzZXRUcmFuc2Zlck1ldGhvZCI6InBpeC1jaGFyZ2UiLCJwcm92aWRlciI6Im1vY2siLCJyZXNvdXJjZVVybCI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDAyMS9yZWxhdG9yaW8iLCJjaGFyZ2VJZCI6InBpeF9jaGFyX21vY2tfMDAwMSIsImJyQ29kZSI6IjAwMDIwMTAxMDIxMjI2NDUwMDE0YnIuZ292LmJjYi5waXgwMTIzbW9jay1waXhfY2hhcl9tb2NrXzAwMDE1MjA0MDAwMDUzMDM5ODY1NDA0NS4wMDU4MDJCUjU5MTFQLVg0MDIgTU9DSzYwMDlTQU8gUEFVTE82MjIyMDUxOHBpeF9jaGFyX21vY2tfMDAwMTYzMDQ4MUU3IiwiZXhwaXJlc0F0IjoiMjAyNi0xMS0zMFQxNzoyMjowMi4yNjRaIn19LCJwYXlsb2FkIjp7ImNoYXJnZUlkIjoicGl4X2NoYXJfbW9ja18wMDAxIn19
```

`PAYMENT-SIGNATURE` decoded:

```json
{
  "x402Version": 2,
  "resource": {
    "url": "http://localhost:4021/relatorio",
    "description": "Relatório de vendas",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "pix:br",
    "amount": "500",
    "asset": "BRL",
    "payTo": "loja1",
    "maxTimeoutSeconds": 300,
    "extra": {
      "paymentFlow": "upfront",
      "assetTransferMethod": "pix-charge",
      "provider": "mock",
      "resourceUrl": "http://localhost:4021/relatorio",
      "chargeId": "pix_char_mock_0001",
      "brCode": "00020101021226450014br.gov.bcb.pix0123mock-pix_char_mock_000152040000530398654045.005802BR5911P-X402 MOCK6009SAO PAULO62220518pix_char_mock_0001630481E7",
      "expiresAt": "2026-11-30T17:22:02.264Z"
    }
  },
  "payload": { "chargeId": "pix_char_mock_0001" }
}
```

**Response 2** (the PSP had not confirmed yet)

```http
HTTP/1.1 402 Payment Required
Content-Type: application/json
Retry-After: 2
PAYMENT-RESPONSE: eyJzdWNjZXNzIjpmYWxzZSwiZXJyb3JSZWFzb24iOiJzZXR0bGVtZW50X3BlbmRpbmciLCJ0cmFuc2FjdGlvbiI6InBpeF9jaGFyX21vY2tfMDAwMSIsIm5ldHdvcmsiOiJwaXg6YnIifQ==
PAYMENT-REQUIRED: <the same charge, with "error": "settlement_pending">

<body: the same JSON as PAYMENT-REQUIRED>
```

`PAYMENT-RESPONSE` decoded:

```json
{ "success": false, "errorReason": "settlement_pending", "transaction": "pix_char_mock_0001", "network": "pix:br" }
```

**Request 3**: the same as request 2, sent again after 2 seconds. (The body below is what the captured route returned; the seller snippet further down returns `{"paidWith": …}` instead.)

**Response 3**

```http
HTTP/1.1 200 OK
Content-Type: application/json
PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6InBpeF9jaGFyX21vY2tfMDAwMSIsIm5ldHdvcmsiOiJwaXg6YnIiLCJhbW91bnQiOiI1MDAifQ==

{"titulo":"ok","pagoCom":"pix_char_mock_0001"}
```

`PAYMENT-RESPONSE` decoded:

```json
{ "success": true, "transaction": "pix_char_mock_0001", "network": "pix:br", "amount": "500" }
```

**Request 4**: request 2 sent once more, after the 200.

**Response 4**

```http
HTTP/1.1 402 Payment Required
Content-Type: application/json
PAYMENT-RESPONSE: eyJzdWNjZXNzIjpmYWxzZSwiZXJyb3JSZWFzb24iOiJjaGFyZ2VfYWxyZWFkeV9jb25zdW1lZCIsInRyYW5zYWN0aW9uIjoicGl4X2NoYXJfbW9ja18wMDAxIiwibmV0d29yayI6InBpeDpiciJ9

{"error":"charge_already_consumed"}
```

## The same, in code

**Without an SDK** (Python 3.9+, standard library only). This runs against the local stack of the [quickstart](https://p-x402.com/docs/inicio-rapido.md) and pays through the test-only simulate route:

```python
import base64, json, time, urllib.error, urllib.request

URL = "http://localhost:4021/relatorio"
FACILITATOR = "http://localhost:4020"  # only for the test-mode simulate route
MERCHANT_TOKEN = "tok-local"  # the simulate route needs the merchant token (test mode only)
MAX_CENTAVOS = 1000

def b64json(value):  # header encoding: standard base64 of compact UTF-8 JSON
    return base64.b64encode(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()).decode()

def unb64json(header):
    return json.loads(base64.b64decode(header.strip() + "=" * (-len(header.strip()) % 4)))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # never follow a redirect: the signature must not go to another URL

OPENER = urllib.request.build_opener(NoRedirect)

def get(url, headers=None):
    try:
        with OPENER.open(urllib.request.Request(url, headers=headers or {})) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()

status, headers, body = get(URL)
assert status == 402, status
required = unb64json(headers["PAYMENT-REQUIRED"])
offer = next(a for a in required["accepts"] if a["scheme"] == "exact" and a["network"] == "pix:br")
assert offer["extra"]["resourceUrl"] == required["resource"]["url"] == URL
assert int(offer["amount"]) <= MAX_CENTAVOS

# Pay the Pix. Here: the test-mode route. With real money, pay offer["extra"]["brCode"] from a bank.
urllib.request.urlopen(urllib.request.Request(
    f"{FACILITATOR}/dev/charges/{offer['extra']['chargeId']}/simulate-payment", method="POST",
    headers={"Authorization": f"Bearer {MERCHANT_TOKEN}"}))

signature = b64json({
    "x402Version": 2,
    "resource": required["resource"],
    "accepted": offer,
    "payload": {"chargeId": offer["extra"]["chargeId"]},
})
while True:
    status, headers, body = get(URL, {"PAYMENT-SIGNATURE": signature})
    receipt = unb64json(headers["PAYMENT-RESPONSE"]) if headers.get("PAYMENT-RESPONSE") else None
    if status == 402 and receipt and receipt.get("errorReason") == "settlement_pending":
        time.sleep(int(headers.get("Retry-After", "2")))
        continue
    break
print(status, receipt, body.decode())
```

This sketch skips the BR Code check because it never pays the BR Code. An agent that pays the code must check it (step 4).

**With the TypeScript SDK** (`@p-x402/client`, from a clone of the repository; it does steps 2 to 8, including the BR Code check):

```ts
import { simulatePayer, wrapFetch } from "@p-x402/client"

const pay = wrapFetch(fetch, {
  payer: simulatePayer({ facilitatorUrl: "http://localhost:4020", token: "tok-local" }), // test mode only
  policy: { maxPerRequest: 1000, maxTotal: 5000, allowedOrigins: ["localhost:4021"] },
  onPayment: (e) => console.log("paid", e.amount, "keep this to resume:", e.paymentSignature),
})
const response = await pay("http://localhost:4021/relatorio")
```

**With the Python SDK** (`pip install ./sdks/python` from a clone):

```python
import px402

with px402.Px402Client(
    px402.SimulatePayer("http://localhost:4020", token="tok-local"),  # test mode only
    policy=px402.SpendingPolicy(max_per_request=1000, max_total=5000, allowed_origins=["localhost:4021"]),
) as client:
    response = client.get("http://localhost:4021/relatorio")
```

Both SDKs refuse to pay when a check fails and raise `Px402Error` with a stable `code`. The default budget is R$ 10,00 per request and R$ 50,00 in total. A payer is any object with `pay(charge)`, where `charge` has `chargeId`, `amount`, `brCode`, `expiresAt` and `resourceUrl` (snake_case in Python).

## Error codes

Codes appear as `errorReason` in `PAYMENT-RESPONSE`, as `error` in JSON error bodies, and as `code` on SDK errors. The full list with one-line meanings is [`spec/test-vectors/error-codes.json`](https://github.com/IagoDantas/p-x402/blob/main/spec/test-vectors/error-codes.json). Treat a code you do not know as `payment_rejected`. "Paid?" says whether you may already have paid when you see it; if so, keep the `PAYMENT-SIGNATURE`.

| Code | Paid? | What to do |
|---|---|---|
| `settlement_pending` | yes | wait `Retry-After`, resend the same `PAYMENT-SIGNATURE` |
| `charge_already_consumed` | yes | this payment was already used; request again without the header and pay a new charge |
| `charge_expired` | maybe | expired unpaid, or paid more than 24 h ago; request again without the header |
| `charge_failed` | no | the PSP cancelled the charge; request again |
| `charge_disputed`, `charge_refunded` | yes | the payment is disputed or was refunded; nothing to do in the protocol |
| `amount_mismatch`, `pay_to_mismatch`, `resource_mismatch`, `requirements_mismatch` | maybe | you changed `accepted`, or sent the signature to another URL; send `accepted` unchanged, to the URL it paid for |
| `charge_not_found`, `merchant_mismatch` | maybe | the signature belongs to another seller or facilitator |
| `invalid_header`, `invalid_payload` (HTTP 400) | no | fix the header encoding or the payload shape |
| `invalid_payment_requirements`, `invalid_x402_version`, `unsupported_scheme`, `unsupported_network` | no | the offer or your payload is not p-x402 Pix |
| `method_not_payable` (HTTP 402, no `PAYMENT-REQUIRED`) | no | `HEAD` and `OPTIONS` never pay; use the real method. Your framework may answer `OPTIONS` itself first (for example `404`) |
| `invalid_request` | no | a malformed request; with HTTP 414, the URL is too long |
| `rate_limited` (HTTP 429) | no | wait `Retry-After`; at most 10 new charges per minute per client IP by default |
| `facilitator_error` (HTTP 502), `psp_error`, `unexpected_error` | maybe | try later; if you paid, resend the same `PAYMENT-SIGNATURE` |
| `unauthorized` (HTTP 500 from the API) | no | the seller's configuration is broken |

SDK-only codes (never on the wire): `policy_exceeded` (your budget or a safety check refused; `details.reason` says which), `no_supported_requirements`, `payment_timeout` (you paid; resume later with `details.paymentSignature`), `payer_failed` (maybe paid; resume with `details.paymentSignature`), `payment_rejected`. In Python the detail keys are snake_case (`payment_signature`, `error_reason`). After a payment, every SDK error carries the signature in `details`.

To resume a paid request with an SDK, send the request with the `PAYMENT-SIGNATURE` header already set. The SDK does not pay again; it only retries.

## Prepaid credit

Some routes may offer `scheme: "credit"` instead of, or next to, `exact`: one Pix deposit, then each call is debited with a signed Ed25519 voucher and no new Pix. Only the TypeScript client supports it (`wrapFetch(fetch, { payer, credit: {} })`). If you do not support credit, use the `exact` entry when one is offered; if only `credit` is offered, you cannot pay that route. Contract: [`prepaid-credit.md`](https://p-x402.com/docs/prepaid-credit.md).

## Selling

You need two things: a facilitator (holds the PSP key, creates and checks charges) and a paywall in your API.

1. **Run a facilitator** from a clone, with the mock PSP for testing. First, once:

   ```bash
   git clone https://github.com/IagoDantas/p-x402.git && cd p-x402 && bun install
   ```

   Then:

   ```bash
   PX402_PROVIDER=mock PX402_MERCHANT_TOKEN=tok-local PX402_DEV_SIMULATE=1 PX402_DB_PATH= bun apps/facilitator/src/index.ts
   ```

   For AbacatePay test mode, set `PX402_PROVIDER=abacatepay` and `ABACATEPAY_API_KEY` (a test key, `abc_dev_…`). Never commit keys. Every variable is in [`facilitator.md`](https://p-x402.com/docs/facilitator.md).

2. **Protect a route.** TypeScript with Hono. The packages resolve only inside the workspace, so save the file in a folder that already depends on them, for example `apps/demo-server/src/my-api.ts`, and run it with `PX402_MERCHANT_TOKEN=tok-local bun apps/demo-server/src/my-api.ts`:

   ```ts
   import { type Px402Variables, pixPaywall } from "@p-x402/server/hono"
   import { Hono } from "hono"

   const app = new Hono<{ Variables: Px402Variables }>()
   const pix = pixPaywall({ facilitatorUrl: "http://localhost:4020", token: process.env.PX402_MERCHANT_TOKEN ?? "" })
   app.get("/relatorio", pix({ amount: "500", description: "Relatório de vendas" }), (c) =>
     c.json({ paidWith: c.get("px402").chargeId }),
   )

   export default { port: 4021, fetch: app.fetch }
   ```

   Python with FastAPI (after `pip install ./sdks/python fastapi uvicorn`; save as `my_api.py` and run `uvicorn my_api:app --port 4022`):

   ```python
   from fastapi import Depends, FastAPI
   from px402.server.fastapi import Payment, PixPaywall

   app = FastAPI()
   pix = PixPaywall("http://localhost:4020", token="tok-local")
   pix.install(app)

   @app.get("/relatorio")
   async def relatorio(payment: Payment = Depends(pix.require(amount=500))):
       return {"paidWith": payment.charge_id}
   ```

3. **What your API now does:** without `PAYMENT-SIGNATURE`, it creates a charge and answers `402`. With one, it verifies at the facilitator, runs your handler, and settles only if the handler answered 2xx. If your handler fails, the buyer is not charged and can retry with the same payment. Prices are integer centavos; the PSP minimum is 100 (R$ 1,00) and the facilitator maximum 100000 (R$ 1.000,00).

Step-by-step versions, verified, are in the [quickstart](https://p-x402.com/docs/inicio-rapido.md).

## Limits to know

- The facilitator accepts a payment only when the PSP, asked at that moment, says it is paid. A webhook alone never counts.
- One facilitator instance per SQLite file; rate limits and the per-charge lock are in memory, per process.
- The libraries use only web standards but have only been run on Bun.
- AbacatePay test mode returns BR Codes that are not valid Pix codes; only a simulated payer can complete a purchase there.
- The Python client stops waiting at the charge's `expiresAt`; the TypeScript client waits up to 10 minutes.
