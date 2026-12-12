# Prepaid credit: scheme `credit` on `pix:br`

> **p-x402** is x402 v2 with Pix: APIs charge per call in Brazilian reais and AI agents pay with Pix, no sign-up or API key. Open source, with TypeScript and Python SDKs. Start with the [guide for AI agents](https://p-x402.com/docs/for-agents/).

One Pix deposit to one seller, then many calls debited from a ledger at the facilitator, each with a signed voucher and no new Pix. It exists because a Pix costs the seller a fixed fee (AbacatePay: R$ 0,80, minimum charge R$ 1,00), so per-call Pix does not work for calls of a few centavos.

This file is in English because it is the build contract: code comments, tests and the test vectors cite its numbered sections (3.3, 3.4, 3.5, 5, 10, 13, 14). The first part is the guide; sections 1 to 17 are the contract. For the per-call protocol, see [`protocolo.md`](https://p-x402.com/docs/protocolo.md); for the facilitator, [`facilitator.md`](https://p-x402.com/docs/facilitator.md).

- [Status](#status)
- [Turning it on](#turning-it-on)
- [What goes over the wire](#what-goes-over-the-wire)
- [Error codes](#error-codes)
- [Limits of this version](#limits-of-this-version)
- [The contract](#1-overview-and-principle)

## Status

| | |
|---|---|
| Built | TypeScript only: `packages/core` (schemas, Ed25519 proofs), `apps/facilitator` (ledger, `/credit/*`), `packages/server` (credit routes), `packages/client` (`wrapFetch` with `credit`). |
| Verified | Unit, regression and end-to-end tests against the in-memory mock PSP (section 15), the credit test vectors, `bun run demo:credit`, and the "Crédito pré-pago" tab of the public demo (https://p-x402-demo.fly.dev/#credito), which runs against AbacatePay in test mode with simulated deposits (`DEMO_CREDIT=on`, see [`apps/demo-web/README.md`](https://github.com/IagoDantas/p-x402/blob/main/apps/demo-web/README.md)). |
| Not verified | With real money. No credit deposit has been paid with real money. |
| Not built | Credit in the Python SDK (its client skips `credit` entries and pays the per-call entry when one is offered; its server has no credit routes). |
| Off by default | In all three places below. When none is set, no credit code runs and the per-call flow is unchanged. |

The code follows this file. The few places where it adds to or narrows the contract are marked **Implementation note**.

## Turning it on

It has to be on in all three places.

**Facilitator.** `PX402_CREDIT=1` for the standalone app, or `credit: {}` in `createFacilitator`. The store must implement `CreditLedger`; both `memoryStore()` and `bunSqliteStore()` do.

```ts
createFacilitator({ provider, store: bunSqliteStore("p-x402.sqlite"), merchants, credit: {} })
```

**Seller.** Add `credit` to the route. The price is per call; `deposit` is the amount of each deposit and top-up, and must be at least the price.

```ts
// R$ 0,05 per call, deposits of R$ 20,00
app.get("/cotacao", pix({ amount: 5, description: "Cotação de ativos", credit: { deposit: 2000 } }), (c) => {
  const payment = c.get("px402") // { chargeId: <debit id>, amount: "5", credit: { creditId, balance, expiresAt } }
  return c.json({ ok: true, balance: payment.credit?.balance })
})
```

With `credit: { deposit, perCall: true }` the 402 also offers the per-call `exact` Pix, so a client without credit can still pay. That only works when the price is at least the PSP minimum (R$ 1,00), and it creates two PSP charges per 402. `route.resource` is not allowed on a credit route.

**Buyer.** Add `credit` to `wrapFetch`. `credit: {}` is enough.

```ts
const paidFetch = wrapFetch(fetch, {
  payer,
  credit: { onReceipt: (e) => console.log("balance", e.balance, "centavos") },
  policy: { maxDeposit: 2000, maxCreditPerCall: 10, maxTotal: 5000, allowedOrigins: ["api.example.com"] },
})
```

| Policy field | Default | Meaning |
|---|---|---|
| `maxDeposit` | 2000 | the largest deposit or top-up the client pays |
| `maxCreditPerCall` | 100 | the most one call may debit; signed into every proof as `maxAmount` |
| `maxTotal` | 5000 | deposits count toward it; debits do not |

To see it run, in one process with the mock PSP:

```bash
bun run demo:credit
```

It deposits R$ 20,00, makes 400 calls at R$ 0,05 with the balance falling to zero, gets a `402 credit_insufficient` on call 401 and tops up the same credit, shows a replayed voucher refused, and prints the ledger. It exits 1 if any number is off.

## What goes over the wire

Summary; the exact rules are in sections 3 and 5.

- **The 402** has an `accepts` entry with `scheme: "credit"`, `amount` = price per call, and `extra.deposit` = a complete per-call Pix requirement for the deposit charge (section 3.1).
- **A deposit attempt** sends `PAYMENT-SIGNATURE` with `payload.type: "deposit"`, the client's Ed25519 public key, the deposit `chargeId`, `maxAmount`, `timestamp`, `nonce` and a signature (section 3.3).
- **A voucher** (every later call) sends `payload.type: "voucher"` with the same fields minus `chargeId`, on the first attempt, with no 402 first.
- **The signature** covers 8 lines: domain, method, URL, `payTo`, `maxAmount`, `chargeId` (empty for a voucher), timestamp, nonce (section 3.4).
- **The receipt** on the 200 is the usual `PAYMENT-RESPONSE`, with `transaction` = the debit id and the credit state in `extensions.credit.info` (section 3.5).
- **The facilitator** adds `POST /credit/settle`, `POST /credit/reverse` and `GET /credit/:creditId` (section 5). `/verify` and `/settle` do not change.
- **Order:** debit first, then the handler. If the handler answers anything but 2xx or throws, the server reverses the debit (section 8). A deposit is never reversed.

## Error codes

Seven codes, in group `credit` of [`error-codes.json`](https://github.com/IagoDantas/p-x402/blob/main/spec/test-vectors/error-codes.json). The 402 for the first three carries a new deposit offer.

| Code | Meaning | What the client does |
|---|---|---|
| `credit_not_found` | no credit for this key at this merchant | deposit (the 402 has the offer) |
| `credit_insufficient` | balance below the price | top up with the same key |
| `credit_expired` | no deposit in the last 30 days | deposit again with the same key; the old balance comes back |
| `credit_frozen` | a deposit of this credit is disputed or refunded | the credit cannot be spent; the client starts over with a new key |
| `credit_proof_invalid` | the signature does not verify | sign again over the exact request; do not retry as is |
| `credit_proof_expired` | the timestamp is more than 60 s from the facilitator's clock | fix the clock and sign again |
| `credit_proof_replayed` | this nonce was already used, or its debit was voided | sign again with a new nonce |

The client handles all of these itself (section 13.4); a caller sees them only as a thrown `Px402Error` when it cannot recover.

## Limits of this version

- **The client key lives in memory only.** If the process ends, the remaining balance cannot be spent. The loss is bounded by `maxDeposit`.
- **No refund of unused balance through the protocol.** The money is already in the seller's PSP account; any refund happens off-protocol.
- **Credit expires 30 days after the last deposit.** A new deposit with the same key revives it.
- **The client clock must be within 60 s of the facilitator's.**
- **A failed reversal, or a server crash between the debit and the response, costs the client at most one call's price.** The seller never loses.
- **One seller per credit.** A key at another seller is a different credit.
- **Only the method and URL are signed**, not the request body. TLS is assumed.
- **Never run with real money.** See [Status](#status).

The full list is in section 17.

---

## 1. Overview and principle

**The problem.** Receiving a Pix costs the seller a fixed fee of about R$ 0,80, and the PSP minimum charge is R$ 1,00. Below a few reais per call, per-call Pix does not make sense.

**Prepaid credit** works like this:
- The buyer pays **one** Pix deposit (for example R$ 20,00) to **one** seller.
- Each later call debits the route price (for example R$ 0,05) from a ledger the facilitator keeps.
- No new Pix is made per call.

**Principles. Each one is enforced, not just documented.**

1. **Money never passes through p-x402.**
   - The deposit is an ordinary Pix charge created through the existing `POST /pix/charges`.
   - The PSP pays it into the seller's own account, exactly like a per-call payment.
   - The ledger only records how much service this seller still owes this buyer.
2. **One seller only.** A credit belongs to a pair `(merchantId, publicKey)`.
   - There is no pooled balance, no transfer between sellers and no payout.
   - There is no refund through the protocol.
3. **The key is the credential.**
   - The client creates an Ed25519 key pair with WebCrypto, one per seller origin.
   - Every call carries a fresh signature over method, URL, payee, price cap, time and a single-use nonce.
   - The `creditId` in receipts is a public identifier and cannot spend anything.
4. **The facilitator is the only authority** for money checks and cryptographic checks. The server SDK reshapes requests and decides whether the handler runs. The client enforces its own spending policy.

### Lifecycle

```
1. GET /cotacao                     -> 402  accepts:[credit{amount:"5", extra.deposit: exact Pix R$20,00}]
2. client pays the deposit Pix
   GET /cotacao + PAYMENT-SIGNATURE{payload.type:"deposit", chargeId, publicKey, proof}
        server -> POST /credit/settle   (one transaction: consume charge, +2000 deposit, -5 debit)
        server -> handler -> 200 + PAYMENT-RESPONSE{amount:"5", balance:"1995"}
3. GET /cotacao + PAYMENT-SIGNATURE{payload.type:"voucher", publicKey, proof}   (no 402 first)
        server -> POST /credit/settle (debit -5) -> handler -> 200 + receipt
4. balance < price                  -> 402 error:"credit_insufficient" + a new deposit offer
   client deposits again with the SAME key -> the same credit, the balance adds up
```

---

## 2. Decisions at a glance

| Question | Decision | Why |
|---|---|---|
| Scheme | A new scheme, `"credit"`, on network `"pix:br"`. | It follows x402 `batch-settlement`'s capital-backed model: a deposit, then a signed voucher per request. It does not take that name, because nothing is escrowed and nothing is redeemed later: the money is already with the seller. Old clients skip it, because `pickPix` and Python's `_pick_pix` only parse `exact`. |
| Where the offer goes | An `accepts[]` entry. `amount` is the per-call price. `extra.deposit` holds a complete Pix `exact` requirement for the deposit charge. | Scheme data belongs in `accepts[].extra` (x402 v2). The server copies the deposit straight from the `/pix/charges` answer. The client reuses its BR Code and resource checks on it. The facilitator runs the unchanged `runChecks()` on it. |
| Flow | `extra.paymentFlow: "upfront"`: debit, then handler, then a compensating reversal if the handler fails. | The handler never runs unpaid, even under 100 concurrent calls. In the v2 spec, `upfront` means "settle before the resource". |
| Credential | `payload.publicKey`: the raw Ed25519 public key in base64url. A credit is `(merchant, publicKey)`. | A top-up binds to the same credit by construction. There is no token to steal. |
| Proof | Ed25519 over an 8-line canonical string (section 3.4). Each attempt has a new `timestamp` and `nonce`. | It covers method, URL, payee, price cap, deposit charge, time and a single-use id. |
| Price cap | The client signs `maxAmount` from its policy. The facilitator debits the route price only when that price is at most `maxAmount`. | The upto-style cap means the seller can never charge more than the client allowed. |
| Receipt | The standard `SettlementResponse`. `transaction` is the debit entry id, `amount` is the amount debited, and the credit state goes in `extensions.credit.info`. | v2 `SettlementResponse` has `extensions` and no `extra`. The existing decoder and schema stay as they are. batch-settlement requires a non-empty commitment id, which the debit id provides. |
| Endpoints | New `POST /credit/settle`, `POST /credit/reverse` and `GET /credit/:creditId`. `/verify` and `/settle` are not touched. | The per-call code path is not modified. |
| Ledger | Append-only entries. There is no balance column: balance is `SUM(amount)`. A debit is one conditional `INSERT … SELECT`. | "balance = sum of entries" holds by definition, and there is one write to reason about. |
| Freeze | Derived. A credit is frozen when any of its deposit charges has `disputed_at` or `refunded_at` set. | Those flags are already written by webhooks and by `applyState`, so there is no new state to keep in sync. |
| Expiry | 30 days after the last deposit. A new deposit revives the credit and its balance. | This bounds the facilitator's obligations. The money is already with the seller. |

---

## 3. Wire format

All example values use the following fixtures. The keys and signatures in them are real and are reproduced in the vectors (section 16).
- Merchant id `loja1`, `payTo` `loja-exemplo`, origin `https://api.example.com`.
- Route `GET /cotacao` at 5 centavos, with a deposit of 2000.
- The Ed25519 seed is bytes `0x00…0x1f`.
- `brCode` values are shortened with `…`.

### 3.1 The 402 offer (`PAYMENT-REQUIRED`)

The server sends this when a request reaches a credit route with no `PAYMENT-SIGNATURE`. The JSON body of the 402 and the header carry the same object.

```json
{
  "x402Version": 2,
  "error": "payment_required",
  "resource": {
    "url": "https://api.example.com/cotacao?ativo=PETR4",
    "description": "Cotação de ativos",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "credit",
      "network": "pix:br",
      "amount": "5",
      "asset": "BRL",
      "payTo": "loja-exemplo",
      "maxTimeoutSeconds": 300,
      "extra": {
        "paymentFlow": "upfront",
        "resourceUrl": "https://api.example.com/cotacao?ativo=PETR4",
        "deposit": {
          "scheme": "exact",
          "network": "pix:br",
          "amount": "2000",
          "asset": "BRL",
          "payTo": "loja-exemplo",
          "maxTimeoutSeconds": 300,
          "extra": {
            "paymentFlow": "upfront",
            "assetTransferMethod": "pix-charge",
            "provider": "mock",
            "resourceUrl": "https://api.example.com/",
            "chargeId": "pix_char_mock_0001",
            "brCode": "00020101021226…6304A1B2",
            "expiresAt": "2026-11-30T12:05:00.000Z"
          }
        }
      }
    }
  ]
}
```

Rules:
- `accepts` holds the `credit` entry. When the route sets `credit.perCall: true`, the per-call `exact` entry comes **first**, exactly as `createCharge` builds it today, and the credit entry follows.
- **Key order** in the credit entry is `scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra`. In `extra` it is `paymentFlow, resourceUrl, deposit`.
- `payTo` and `maxTimeoutSeconds` on the credit entry are copied from the deposit requirement.
- **`extra.deposit.extra.resourceUrl` is the origin root**, `new URL("/", resourceUrl).href`.
  - A deposit buys credit at the seller, not one resource.
  - So a deposit that was paid but whose request failed can be presented again on any credit route of that origin, **whatever that route's own `credit.deposit`**: the server takes the presented deposit's `amount` (section 7.2), and the facilitator checks it against its charge record.
- The deposit charge is created through `POST /pix/charges` with body `{resource:{url:<origin root>}, amount:<deposit>, description:<credit.description ?? "Crédito pré-pago">}`.
- **The per-IP limiter is taken once per 402**, even when two charges are created.

### 3.2 The top-up 402

The server sends a top-up offer when `/credit/settle` refuses with `credit_insufficient`, `credit_expired` or `credit_not_found`:
- The same shape as 3.1, with `"error": "credit_insufficient"` (or the other reason) and a **new** deposit charge.
- A failing `PAYMENT-RESPONSE`, which carries the current credit state whenever the credit exists:

```json
{
  "success": false,
  "errorReason": "credit_insufficient",
  "transaction": "",
  "network": "pix:br",
  "extensions": { "credit": { "info": {
    "creditId": "cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M",
    "balance": "0",
    "expiresAt": "2026-12-30T12:00:00.000Z"
  } } }
}
```

### 3.3 `PAYMENT-SIGNATURE`

**Deposit.** This opens credit or tops it up, and also pays for this same call. `accepted` is the credit offer **verbatim**, including `extra.deposit`.

```json
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/cotacao?ativo=PETR4", "description": "Cotação de ativos", "mimeType": "application/json" },
  "accepted": { "scheme": "credit", "network": "pix:br", "amount": "5", "asset": "BRL", "payTo": "loja-exemplo", "maxTimeoutSeconds": 300,
    "extra": { "paymentFlow": "upfront", "resourceUrl": "https://api.example.com/cotacao?ativo=PETR4", "deposit": { "…": "as offered" } } },
  "payload": {
    "type": "deposit",
    "publicKey": "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg",
    "chargeId": "pix_char_mock_0001",
    "maxAmount": "100",
    "timestamp": 1796040000,
    "nonce": "q8Zr3Kx0VbN1sT6wYpL2dA",
    "signature": "RfI1CCe8mDgKH0S5MXMCHZhQD9YzMnTE2QdK80q89bnYuvG-Qb7bhBjqdF2yWo1HYCY0lfUvfEbH7rrS11hKCQ"
  }
}
```

**Voucher.** This debits a later call. It is sent on the first attempt, with no 402 round trip.
- `accepted` is the cached credit entry for this route **without** `extra.deposit`.
- Its `extra.resourceUrl` is the canonical URL of the current request.

```json
{
  "x402Version": 2,
  "accepted": { "scheme": "credit", "network": "pix:br", "amount": "5", "asset": "BRL", "payTo": "loja-exemplo", "maxTimeoutSeconds": 300,
    "extra": { "paymentFlow": "upfront", "resourceUrl": "https://api.example.com/cotacao?ativo=VALE3" } },
  "payload": {
    "type": "voucher",
    "publicKey": "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg",
    "maxAmount": "100",
    "timestamp": 1796040007,
    "nonce": "Hc4m9TQe2LwX7aZpB0kR1g",
    "signature": "3fL1-imAWorsUcsDcVjLpwXpnbH0SwaTTK5407i1BTQxKpBwQzGpkkC2-F8xJ4eSww0gkPObWJwnaZ6kAUzrDA"
  }
}
```

**Payload key order:** `type, publicKey, chargeId (deposit only), maxAmount, timestamp, nonce, signature`. The payload object is **strict**: an unknown key makes it invalid.

### 3.4 The canonical string that is signed

The signature is Ed25519 (WebCrypto `{name:"Ed25519"}`) over the UTF-8 bytes of these **8 lines**, joined by `"\n"`, with no trailing newline:

```
p-x402-credit-v1
<METHOD>
<url>
<payTo>
<maxAmount>
<chargeId, or the empty string for a voucher>
<timestamp>
<nonce>
```

For example, the deposit above signs:

```
p-x402-credit-v1
GET
https://api.example.com/cotacao?ativo=PETR4
loja-exemplo
100
pix_char_mock_0001
1796040000
q8Zr3Kx0VbN1sT6wYpL2dA
```

The voucher above signs the same layout, with URL `…?ativo=VALE3`, an empty 6th line, timestamp `1796040007` and nonce `Hc4m9TQe2LwX7aZpB0kR1g`.

**Who supplies each field to the verifier.** The facilitator rebuilds the string from **server-owned** values whenever one exists:

| Line | Signer (client) | Verifier (facilitator) |
|---|---|---|
| METHOD | `request.method.toUpperCase()` | `body.method`, which the server SDK sets |
| url | `canonicalRequestUrl(request.url)`, which is `u.origin + u.pathname + u.search` | `paymentRequirements.extra.resourceUrl`, from the server SDK's existing `resourceUrlFor()` |
| payTo | `offer.payTo` | `paymentRequirements.payTo`, after checking it equals the merchant's `payTo` |
| maxAmount | `policy.maxCreditPerCall` | `payload.maxAmount` |
| chargeId | the deposit charge id, or `""` | `payload.chargeId ?? ""`, after checking it equals `paymentRequirements.extra.deposit.extra.chargeId` |
| timestamp, nonce | the client's own values | `payload.timestamp`, `payload.nonce` |

**The URLs on both sides agree.**
- On a credit route the server puts `canonicalRequestUrl(resourceUrlFor(request))` in the offer and in `paymentRequirements.extra.resourceUrl`: the same origin + pathname + search form the client signs. So a URL ending in a bare `?` agrees too.
- They agree whenever `publicOrigin` is set, or when the server sees the URL the client used.
- **The client checks this before it pays.** If the offer's `extra.resourceUrl` is not `canonicalRequestUrl(request.url)` (for example a proxy that rewrites the path), no proof could ever verify. The client then takes the per-call `exact` entry if there is one, and otherwise throws `policy_exceeded` with reason `resource_url_mismatch`. No deposit is paid (section 13.3).
- A mismatch that still reaches the facilitator makes the signature fail. This fails closed with `credit_proof_invalid`.
- `route.resource` is **forbidden** on credit routes (section 7), because it would make the signed URL differ from the request.

**No field can contain `"\n"`.** Each one is limited by its schema (section 3.6), and WHATWG URL serialization never emits a raw newline. So the string splits into its fields in only one way.

### 3.5 The receipt (`PAYMENT-RESPONSE` on the 200)

```json
{
  "success": true,
  "transaction": "dbt_5d1f0c7a9b3e4f2a8c6d0e1f2a3b4c5d",
  "network": "pix:br",
  "amount": "5",
  "extensions": { "credit": { "info": {
    "creditId": "cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M",
    "balance": "1995",
    "expiresAt": "2026-12-30T12:00:00.000Z",
    "deposit": { "chargeId": "pix_char_mock_0001", "amount": "2000" }
  } } }
}
```

- `transaction` is the debit ledger entry id: `dbt_` followed by 32 hex characters. This is the commitment identifier.
- `amount` is the amount debited (the route price).
- `info.balance` is the balance **after** this debit.
- `info.deposit` appears only when this request carried a deposit, including a deposit the facilitator had already applied (a resend after a lost response).
- The server rebuilds the receipt from these whitelisted fields and never forwards the facilitator's object as it came. The existing LGPD rule applies: no `payer`.
- The "credit token" the client receives is `creditId`. It identifies the credit; spending needs the private key.

### 3.6 Field formats (all regexes are anchored)

| Field | Format |
|---|---|
| `publicKey` | `^[A-Za-z0-9_-]{43}$`, base64url without padding. It must decode to exactly 32 bytes. |
| `signature` | `^[A-Za-z0-9_-]{86}$`. It must decode to exactly 64 bytes. |
| `nonce` | `^[A-Za-z0-9_-]{22,64}$`. The client uses 16 random bytes, base64url-encoded. |
| `timestamp` | An integer in unix **seconds**, from 1 to 9 999 999 999. |
| `maxAmount`, `amount` | The existing `AtomicAmountSchema`. |
| `chargeId` (in the credit payload) | `^[A-Za-z0-9_.:-]{1,128}$` |
| `method` (facilitator body) | `^[A-Z]{1,16}$` |
| `payTo` | 1 to 128 characters, with no control characters `[\x00-\x1f\x7f]` |
| `creditId` | `"cr_" + base64url(SHA-256(UTF-8(merchantId + "\n" + publicKey)))`, which is `^cr_[A-Za-z0-9_-]{43}$`. The facilitator derives it. Different merchants never share a `creditId`. |
| `balance` | `^(0|[1-9][0-9]{0,15})$` |
| entry ids | `dep_`, `dbt_` or `rev_`, followed by `crypto.randomUUID()` with its dashes removed |

---

## 4. Core additions (`packages/core`, landed by WP0)

### 4.1 Constants (append to `constants.ts`)

```ts
export const CREDIT_SCHEME = "credit"
export const CREDIT_PROOF_DOMAIN = "p-x402-credit-v1"
export const CREDIT_EXTENSION_KEY = "credit"
/** ±window, in seconds, around facilitator time. */
export const CREDIT_PROOF_WINDOW_SECONDS = 60
/** Nonce rows live this much longer than the window (see section 10). */
export const CREDIT_NONCE_RETENTION_SLACK_SECONDS = 300
/** A credit is usable this long after its latest deposit. */
export const CREDIT_TTL_SECONDS = 2_592_000
export const CREDIT_DEFAULT_DESCRIPTION = "Crédito pré-pago"
```

### 4.2 Schemas and helpers (new file `credit.ts`, exported from `index.ts`)

**Field schemas:** `CreditPublicKeySchema`, `CreditSignatureSchema`, `CreditNonceSchema`, `CreditChargeIdSchema`, `CreditMethodSchema`, `CreditBalanceSchema`.

**Message schemas** (types use the same names without `Schema`):

```ts
CreditExtraSchema = z.object({
  paymentFlow: z.literal(PIX_PAYMENT_FLOW),
  resourceUrl: HttpUrlSchema,
  deposit: PixPaymentRequirementsSchema.optional(),
})

CreditPaymentRequirementsSchema = z.object({
  scheme: z.literal(CREDIT_SCHEME), network: z.literal(PIX_NETWORK), amount: AtomicAmountSchema,
  asset: z.literal(PIX_ASSET), payTo: <payTo rule>, maxTimeoutSeconds: z.number().int().positive(),
  extra: CreditExtraSchema,
})

CreditVoucherPayloadSchema = z.strictObject({
  type: z.literal("voucher"), publicKey, maxAmount: AtomicAmountSchema, timestamp, nonce, signature,
})

CreditDepositPayloadSchema = z.strictObject({
  type: z.literal("deposit"), publicKey, chargeId: CreditChargeIdSchema, maxAmount, timestamp, nonce, signature,
})

CreditPayloadSchema = z.discriminatedUnion("type", [CreditVoucherPayloadSchema, CreditDepositPayloadSchema])

CreditPaymentPayloadSchema = PaymentPayloadSchema.extend({
  accepted: CreditPaymentRequirementsSchema, payload: CreditPayloadSchema,
})

CreditReceiptInfoSchema = z.object({
  creditId: /^cr_[A-Za-z0-9_-]{43}$/, balance: CreditBalanceSchema, expiresAt: z.iso.datetime({ offset: true }),
  deposit: z.object({ chargeId: CreditChargeIdSchema, amount: AtomicAmountSchema }).optional(),
})
```

**Facilitator wire schemas** (section 5):
- `CreditSettleRequestSchema = z.object({ x402Version: z.literal(2), method: CreditMethodSchema, paymentPayload: CreditPaymentPayloadSchema, paymentRequirements: CreditPaymentRequirementsSchema })`
- `CreditReverseRequestSchema = z.strictObject({ x402Version: z.literal(2), publicKey, nonce, timestamp, transaction: /^dbt_[0-9a-f]{32}$/.optional() })`
- `CreditReverseResponseSchema = z.object({ reversed: z.boolean(), transaction: z.string().optional(), balance: CreditBalanceSchema.optional() })`
- `CreditStatementSchema`: the body of `GET /credit/:creditId` (section 5.3).

**Functions.** All are web-standard, with no Bun or Node APIs, because `tsconfig.lib.json` has `types: []`.

```ts
export function base64UrlEncode(bytes: Uint8Array): string
export function base64UrlDecode(text: string): Uint8Array | undefined          // undefined on bad input
export function canonicalRequestUrl(url: string | URL): string                  // origin + pathname + search
export interface CreditProofFields {
  method: string; url: string; payTo: string; maxAmount: string; chargeId: string; timestamp: number; nonce: string
}
export function creditProofMessage(fields: CreditProofFields): string           // the 8 lines of section 3.4
export async function generateCreditKey(): Promise<{ keyPair: CryptoKeyPair; publicKey: string }> // private key non-extractable
export async function signCreditProof(privateKey: CryptoKey, fields: CreditProofFields): Promise<string>
/** false on any decode, length, import or verify failure; never throws */
export async function verifyCreditProof(publicKey: string, fields: CreditProofFields, signature: string): Promise<boolean>
export async function creditIdFor(merchantId: string, publicKey: string): Promise<string>
/** Reads and validates extensions.credit.info of a SettlementResponse; undefined when absent or invalid. */
export function readCreditReceiptInfo(settlement: SettlementResponse): CreditReceiptInfo | undefined
```

WebCrypto details:
- In TS DOM lib, `generateKey` may need a cast to `CryptoKeyPair`.
- Raw public key: `exportKey("raw", publicKey)`.
- Verify: `importKey("raw", bytes, {name:"Ed25519"}, false, ["verify"])`.
- Bun 1.3, Chrome 137+, Firefox 129+ and Safari 17+ support all of this.

### 4.3 New error codes

They are **appended after `payment_rejected`**, in this order, to `PX402_ERROR_CODES`, to `MEANINGS` (in the new group `"credit"`) in `generator/error-codes.ts`, and to Python's `PX402_ERROR_CODES` tuple:

| Code | Meaning (exact text for `MEANINGS`) |
|---|---|
| `credit_not_found` | no credit for this key at this merchant; the 402 offers a deposit |
| `credit_insufficient` | the credit balance is below the call price; the 402 offers a top-up |
| `credit_frozen` | a deposit of this credit is disputed or refunded; the credit cannot be spent |
| `credit_expired` | no deposit within the credit lifetime; a new deposit with the same key revives it |
| `credit_proof_invalid` | the credit proof signature does not verify for this key, method, URL, payee, cap, charge, time and nonce |
| `credit_proof_expired` | the credit proof timestamp is outside the facilitator's time window |
| `credit_proof_replayed` | this credit proof nonce was already used, or its debit was voided |

**Reused codes:**
- `amount_mismatch` when the price is above the signed `maxAmount`.
- `pay_to_mismatch`, `requirements_mismatch`, `invalid_payload`, `invalid_x402_version`.
- `settlement_pending` and every `charge_*` code, for the deposit charge.

**New client `policy_exceeded` reasons** (these are reasons, not codes): `max_deposit` and `max_credit_per_call`.

---

## 5. Facilitator endpoints

`createFacilitator` gains a new option:

```ts
credit?: {
  ttlSeconds?: number;
  proofWindowSeconds?: number;
}
```

The defaults are `CREDIT_TTL_SECONDS` and `CREDIT_PROOF_WINDOW_SECONDS`.

**When `credit` is set:**
- The store must also implement `CreditLedger` (section 6). Otherwise `createFacilitator` throws `Px402Error("invalid_request", "facilitator: credit needs a store with a credit ledger")`.
- `/supported` gains a second kind: `{x402Version:2, scheme:"credit", network:"pix:br", extra:{paymentFlow:"upfront", proofWindowSeconds:60}}`.
- The standalone facilitator turns credit on with `PX402_CREDIT=1`, read in `config.ts` as `credit: boolean`. Any value other than `1` or `0` is a config error.
- `ttlSeconds` and `proofWindowSeconds` must be positive integers, or `createFacilitator` throws `invalid_request`.

**When `credit` is not set:** the routes below are not registered, so they return 404, and `/supported` stays byte-identical.

**What all three routes share:**
- Merchant bearer authentication. A bad token gets `401 {"error":"unauthorized"}`.
- The 64 KB body limit. A body over it gets `413`.
- The ledger is always addressed by `creditIdFor(merchant.id, publicKey)`, so a merchant can never reach another merchant's credit.

### 5.1 `POST /credit/settle`

This applies an optional deposit and then debits one call, as **one** store transaction.

**Headers:** `Authorization: Bearer <merchant token>` and **`Idempotency-Key`, which is required** and must match `^[A-Za-z0-9_-]{1,128}$`.

**Request body:** `CreditSettleRequest`. The server SDK builds `paymentRequirements` itself; `paymentPayload` is the client's decoded `PAYMENT-SIGNATURE`, unchanged.

```json
{
  "x402Version": 2,
  "method": "GET",
  "paymentPayload": { "x402Version": 2, "accepted": { "…": "client's" }, "payload": { "type": "deposit", "…": "…" } },
  "paymentRequirements": {
    "scheme": "credit", "network": "pix:br", "amount": "5", "asset": "BRL", "payTo": "loja-exemplo", "maxTimeoutSeconds": 300,
    "extra": {
      "paymentFlow": "upfront",
      "resourceUrl": "https://api.example.com/cotacao?ativo=PETR4",
      "deposit": { "scheme": "exact", "network": "pix:br", "amount": "2000", "asset": "BRL", "payTo": "loja-exemplo", "maxTimeoutSeconds": 300,
        "extra": { "paymentFlow": "upfront", "assetTransferMethod": "pix-charge", "provider": "mock",
          "resourceUrl": "https://api.example.com/", "chargeId": "pix_char_mock_0001",
          "brCode": "00020101021226…6304A1B2", "expiresAt": "2026-11-30T12:05:00.000Z" } }
    }
  }
}
```

`extra.deposit` must be present **exactly when** `payload.type === "deposit"`.

**Responses:**

| Status | When | Body |
|---|---|---|
| 200 | The call was debited | The success `SettlementResponse` from section 3.5 |
| 200 | A business refusal | `{success:false, errorReason, transaction:"", network:"pix:br", extensions?:{credit:{info}}}`. `info` is present whenever the credit exists. |
| 400 | `Idempotency-Key` is missing or malformed | `{success:false, errorReason:"invalid_request", transaction:"", network:"pix:br"}` |
| 400 | The body is not JSON, or fails the schema | The same, with `invalid_payload` |
| 401, 404, 413 | As described above | |

**Checks, in order.** The first failure answers. Steps 1 to 7 write nothing.

1. **Versions.** If `body.x402Version` or `paymentPayload.x402Version` is not 2: `invalid_x402_version` (200). Then parse with `CreditSettleRequestSchema`; a failure gives `invalid_payload` (400).
2. **Payee.** `paymentRequirements.payTo === merchant.payTo` and `paymentPayload.accepted.payTo === paymentRequirements.payTo`. Otherwise `pay_to_mismatch`.
3. **Deposit consistency.**
   - `payload.type === "deposit"` exactly when `paymentRequirements.extra.deposit` is present.
   - A deposit also needs `paymentPayload.accepted.extra.deposit`. On a voucher, that field is ignored.
   - `payload.chargeId === paymentRequirements.extra.deposit.extra.chargeId`.
   - Otherwise `requirements_mismatch`.
4. **Price cap.** `Number(paymentRequirements.amount) <= Number(payload.maxAmount)`. Otherwise `amount_mismatch`.
5. **No early window check.** The window is checked only in the store (step 9, section 6.3), **after** the `Idempotency-Key` lookup. A same-key retry of a debit that already committed must get its stored answer even when it arrives after the proof left the window (a lost response, a slow facilitator, a client clock near the edge of the tolerance); refusing it with `credit_proof_expired` would leave a debit for a resource that is never delivered and make the client pay again.
6. **Signature.** `verifyCreditProof(payload.publicKey, fields, payload.signature)` with `fields` built as in the section 3.4 table. Otherwise `credit_proof_invalid`.
7. **Credit id.** `creditId = await creditIdFor(merchant.id, payload.publicKey)`.
8. **Deposit only.**
   - Call the **unchanged** `runChecks(checkContext(merchant, false), synthesized)`, where `synthesized` is `{x402Version:2, paymentPayload:{x402Version:2, accepted: paymentPayload.accepted.extra.deposit, payload:{chargeId}}, paymentRequirements: paymentRequirements.extra.deposit}`.
   - Then `applyState` if there was a PSP observation, exactly as `/settle` does.
   - If the result is not ok **and** its reason is not `charge_already_consumed`, refuse with that reason. This covers `settlement_pending`, `charge_expired` and the rest. **The refusal still goes through the store** (step 9) as `settleCredit({...op, preRefusal: reason})`, so the nonce of a proof whose signature verified is always burned: a `settlement_pending` deposit proof cannot be replayed after the Pix lands.
   - If it is ok or `charge_already_consumed`, continue with `deposit = {chargeId, amount: Number(result.record.amount)}`. The store decides whether this is a replay of a deposit already applied to this credit.
9. **Store.** Call `store.settleCredit({...})` (section 6.3) with `at = now()` taken **right before** the call. Map the result to the response.

### 5.2 `POST /credit/reverse`

This gives back the amount of one debit, or burns that nonce if no debit happened. **It only undoes the debit of the settle attempt that made it.**

**Headers:** `Authorization: Bearer <merchant token>` and **`Idempotency-Key`, which is required**: the key of the `/credit/settle` attempt being undone, same format as on settle.

**Request:** `CreditReverseRequest`. `transaction` is optional: the debit id that the caller's own settle returned, sent when it has one (`finalize` after a failed handler).

```json
{ "x402Version": 2, "publicKey": "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg", "nonce": "Hc4m9TQe2LwX7aZpB0kR1g", "timestamp": 1796040007, "transaction": "dbt_5d1f0c7a9b3e4f2a8c6d0e1f2a3b4c5d" }
```

**Responses:**
- 200 `{"reversed":true,"transaction":"rev_…","balance":"2000"}`. A repeated call returns the same `transaction`.
- 200 `{"reversed":false}`. Either no debit exists for this nonce, so a tombstone was written, or the debit belongs to another attempt and nothing was written (section 6.4).
- 400 `{"error":"invalid_request"}` when `Idempotency-Key` is missing or malformed.
- 400 `{"error":"invalid_payload"}`.
- 401, 404, 413 as described above.

The call is idempotent. A merchant can reverse only debits of its own credits, and a reversal only ever returns value to the client. Binding it to the attempt matters because the proof is public to whoever sent it: a client that replays a voucher that was already delivered gets `credit_proof_replayed`, and if that answer is lost the server's reverse carries the replay's key, which does not match, so the delivered debit stands.

### 5.3 `GET /credit/:creditId`

This is merchant-authenticated and read-only. It is used for audits, the demo and end-to-end tests. Another merchant's credit, or an unknown id, gets `404 {"error":"credit_not_found"}`.

```json
{
  "creditId": "cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M",
  "balance": "1995",
  "frozen": false,
  "expiresAt": "2026-12-30T12:00:00.000Z",
  "entries": [
    { "id": "dep_…", "kind": "deposit", "amount": "2000", "ref": "pix_char_mock_0001", "balanceAfter": "2000", "at": "2026-11-30T12:00:00.000Z" },
    { "id": "dbt_…", "kind": "debit", "amount": "-5", "ref": "q8Zr3Kx0VbN1sT6wYpL2dA", "balanceAfter": "1995", "at": "2026-11-30T12:00:00.000Z" }
  ]
}
```

`amount` is a signed integer string. Entries are in `seq` order.

---

## 6. Ledger store

### 6.1 Interface

The `CreditLedger` interface is new and lives in `apps/facilitator/src/store.ts`. **`ChargeStore` is not changed**, so existing fakes keep compiling.
- `memoryStore()` and `bunSqliteStore()` now return `ChargeStore & CreditLedger`.
- The ledger must share the charge store's state, because a deposit consumes a charge in the same transaction.

```ts
export type CreditEntryKind = "deposit" | "debit" | "reversal"
export interface CreditEntry {
  id: string; seq: number; creditId: string; kind: CreditEntryKind
  /** centavos, signed: deposit > 0, debit < 0, reversal > 0 */
  amount: number
  /** deposit: chargeId; debit and reversal: the proof nonce */
  ref: string
  balanceAfter: number; at: number
}
export interface CreditView {
  creditId: string; merchantId: string; publicKey: string; createdAt: number
  balance: number; frozen: boolean; expiresAt: number
}
export type CreditRefusal =
  | "credit_not_found" | "credit_insufficient" | "credit_frozen" | "credit_expired"
  | "credit_proof_expired" | "credit_proof_replayed"
  | "charge_not_found" | "charge_already_consumed" | "charge_disputed" | "charge_refunded"
export interface CreditSettleOp {
  merchantId: string; creditId: string; publicKey: string
  nonce: string; proofTs: number /* ms */; idemKey: string; at: number
  windowMs: number; nonceRetentionMs: number /* windowMs + slack */; ttlMs: number
  price: number; debitId: string
  deposit?: { chargeId: string; amount: number; entryId: string }
  /** A refusal decided before the store (deposit charge checks). The store only burns the nonce and returns it. */
  preRefusal?: Px402ErrorCode
}
export type CreditSettleResult =
  | { ok: true; replay: boolean; debit: CreditEntry; balance: number; expiresAt: number; deposit?: CreditEntry }
  | { ok: false; reason: CreditRefusal | Px402ErrorCode; credit?: { balance: number; expiresAt: number } }
export interface CreditReverseOp {
  merchantId: string; creditId: string; nonce: string; proofTs: number
  /** Idempotency-Key of the settle attempt being undone */
  idemKey: string
  /** the debit id that attempt's settle returned, when known */
  debitId?: string
  at: number; entryId: string
}
export type CreditReverseResult =
  | { reversed: true; replay: boolean; entry: CreditEntry; balance: number }
  | { reversed: false }
export interface CreditLedger {
  settleCredit(op: CreditSettleOp): Promise<CreditSettleResult>
  reverseCredit(op: CreditReverseOp): Promise<CreditReverseResult>
  /** `ttlMs` drives `expiresAt`; it defaults to CREDIT_TTL_SECONDS·1000. */
  getCredit(merchantId: string, creditId: string, ttlMs?: number): Promise<CreditView | undefined>
  listCreditEntries(merchantId: string, creditId: string): Promise<CreditEntry[]>
}
export function isCreditLedger(store: ChargeStore): store is ChargeStore & CreditLedger
```

Ids and `at` come from the caller, so the store methods stay synchronous inside.

**Implementation note.** Both stores add three fail-closed guards to this interface:
- A price that is not a safe integer throws (the facilitator already refuses it with `amount_mismatch` in step 4 of 5.1).
- When the credit row of `creditId` exists with another merchant or key, the store throws before consuming the charge (SQLite rolls back). The facilitator always derives `creditId` from the merchant and key, so real requests never reach it.
- Before any write, a nonce that already has a `debit` entry in this credit is refused with `credit_proof_replayed`, even when its `credit_nonces` row was pruned. This only matters if the clock moved back by more than the slack.
- A deposit whose charge belongs to another merchant gets `charge_not_found` from the store, whatever its flags; `runChecks` normally refuses it earlier with `merchant_mismatch`.

### 6.2 SQL schema (bun:sqlite)

This is a separate `CREDIT_SCHEMA` string, run after `SCHEMA`.
- Every statement is `IF NOT EXISTS`, so existing database files gain the tables when they are opened.
- `charges` is not altered.

```sql
CREATE TABLE IF NOT EXISTS credits (
  credit_id   TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (merchant_id, public_key)
);
CREATE TABLE IF NOT EXISTS credit_entries (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  credit_id     TEXT NOT NULL REFERENCES credits (credit_id),
  kind          TEXT NOT NULL CHECK (kind IN ('deposit', 'debit', 'reversal')),
  amount        INTEGER NOT NULL CHECK ((kind = 'debit' AND amount < 0) OR (kind <> 'debit' AND amount > 0)),
  ref           TEXT NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  at            INTEGER NOT NULL
);
-- one charge is credited at most once, ever, across all credits and merchants
CREATE UNIQUE INDEX IF NOT EXISTS credit_entries_deposit_once ON credit_entries (ref) WHERE kind = 'deposit';
-- one debit per nonce per credit, forever; one reversal per debit
CREATE UNIQUE INDEX IF NOT EXISTS credit_entries_ref_once ON credit_entries (credit_id, kind, ref);
CREATE INDEX IF NOT EXISTS credit_entries_by_credit ON credit_entries (credit_id, seq);
CREATE TRIGGER IF NOT EXISTS credit_entries_no_update BEFORE UPDATE ON credit_entries
  BEGIN SELECT RAISE(ABORT, 'credit_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS credit_entries_no_delete BEFORE DELETE ON credit_entries
  BEGIN SELECT RAISE(ABORT, 'credit_entries is append-only'); END;
-- replay and idempotency store (bounded, see section 10)
CREATE TABLE IF NOT EXISTS credit_nonces (
  credit_id TEXT NOT NULL,
  nonce     TEXT NOT NULL,
  proof_ts  INTEGER NOT NULL,          -- ms
  idem_key  TEXT NOT NULL,             -- '' for a tombstone written by reverse
  outcome   TEXT NOT NULL,             -- 'ok' | a CreditRefusal | 'voided'
  debit_id  TEXT,
  PRIMARY KEY (credit_id, nonce)
);
CREATE INDEX IF NOT EXISTS credit_nonces_proof_ts ON credit_nonces (proof_ts);
```

Derived values (in SQL, with `$c` = `credit_id`):
- **balance:** `SELECT COALESCE(SUM(amount), 0) FROM credit_entries WHERE credit_id = $c`
- **expiresAt:** `(SELECT MAX(at) FROM credit_entries WHERE credit_id = $c AND kind = 'deposit') + $ttlMs`. The credit is usable while `expiresAt > at`.
- **frozen:** `EXISTS (SELECT 1 FROM credit_entries d JOIN charges ch ON ch.id = d.ref WHERE d.credit_id = $c AND d.kind = 'deposit' AND (ch.disputed_at IS NOT NULL OR ch.refunded_at IS NOT NULL))`

### 6.3 `settleCredit`: one `db.transaction(fn).immediate(op)`

Business refusals are **returned, never thrown**, so the nonce row commits along with the refusal. Only unexpected errors throw, which rolls back everything.

1. **Prune.** `DELETE FROM credit_nonces WHERE proof_ts < $at − $nonceRetentionMs`.
2. **Nonce lookup.** `SELECT idem_key, outcome, debit_id FROM credit_nonces WHERE credit_id = $c AND nonce = $n`. It runs **before** the window check, so a retry is answered from its row whatever the time.
   - **Row found, same `idem_key`, `outcome = 'ok'`:** this is a retry of a debit that succeeded. Load the entry `debit_id` and return `{ok:true, replay:true, debit, balance: debit.balanceAfter, expiresAt, deposit?}`. `deposit` is the deposit entry for `op.deposit.chargeId` when it belongs to this credit.
   - **Row found, same `idem_key`, any other outcome:** return `{ok:false, reason: outcome}`.
   - **Row found, any other `idem_key`, tombstones included:** return `credit_proof_replayed`.
3. **Window, authoritative.** Only for a nonce with no row: if `proofTs < at − windowMs` or `proofTs > at + windowMs`, return `credit_proof_expired`. No nonce row is written.
3b. **Pre-refusal.** If `op.preRefusal` is set, the refusal is `op.preRefusal`; go to step 6 (write nothing but the nonce row).
4. **Deposit (when `op.deposit` is set):**
   1. `SELECT credit_id FROM credit_entries WHERE kind = 'deposit' AND ref = $chargeId`.
      - If it is this credit, this is a **deposit replay**: skip to step 5 and remember the entry.
      - If it is another credit, the refusal is `charge_already_consumed`; go to step 6.
   2. If the credit exists and is **frozen**, the refusal is `credit_frozen`; go to step 6. The charge is **not** consumed, so the client can still deposit it under a new key.
   3. Consume the charge:
      ```sql
      UPDATE charges SET consumed_at = $at, consumed_key = 'credit:' || $c
      WHERE id = $chargeId AND merchant_id = $m
        AND consumed_at IS NULL AND disputed_at IS NULL AND refunded_at IS NULL
      ```
      If `changes !== 1`, read the charge. The refusal is `charge_refunded`, then `charge_disputed`, then `charge_already_consumed`, then `charge_not_found`, in that order of precedence. Go to step 6.
      The `consumed_key` value `"credit:…"` contains `:`, so it can never equal a valid `Idempotency-Key`. A per-call `/settle` replay can therefore never succeed on a deposit charge.
   4. `INSERT OR IGNORE INTO credits (credit_id, merchant_id, public_key, created_at) VALUES ($c, $m, $k, $at)`.
   5. ```sql
      INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
      SELECT $depositId, $c, 'deposit', $amount, $chargeId, b.balance + $amount, $at
      FROM (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b
      ```
5. **Debit: the single conditional write.**
   ```sql
   INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
   SELECT $debitId, $c, 'debit', -$price, $nonce, b.balance - $price, $at
   FROM (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b
   WHERE b.balance >= $price
     AND EXISTS (SELECT 1 FROM credits WHERE credit_id = $c AND merchant_id = $m)
     AND (SELECT MAX(at) FROM credit_entries WHERE credit_id = $c AND kind = 'deposit') + $ttlMs > $at
     AND NOT EXISTS (SELECT 1 FROM credit_entries d JOIN charges ch ON ch.id = d.ref
                     WHERE d.credit_id = $c AND d.kind = 'deposit'
                       AND (ch.disputed_at IS NOT NULL OR ch.refunded_at IS NOT NULL))
   ```
   - `changes === 1` means the call is debited.
   - `changes === 0` means a refusal. Classify it in the same transaction, in this order: no credit row gives `credit_not_found`, then frozen gives `credit_frozen`, then expired gives `credit_expired`, and otherwise `credit_insufficient`.
6. **Record the nonce.** This always runs once step 2 found no row and step 3 passed.
   `INSERT INTO credit_nonces (credit_id, nonce, proof_ts, idem_key, outcome, debit_id) VALUES ($c, $n, $proofTs, $idemKey, $outcome, $debitIdOrNull)`.
   Then return the result. On a refusal, `credit` is `{balance, expiresAt}` whenever the credit row exists.

**A refusal in step 4 skips step 5.** Then:
- The deposit refusals are `charge_already_consumed`, `credit_frozen` and the other `charge_*` codes.
- Only the nonce row is written, because the consume UPDATE changed nothing.

**After a successful deposit, step 5 cannot fail:**
- `route.credit.deposit` is at least the price.
- The frozen check ran first.
- The deposit just extended the expiry.

If step 5 does fail anyway (a bug), the deposit stays committed, because it is real money that came in. The refusal is returned.

### 6.4 `reverseCredit`: one immediate transaction

0. **Ownership.** If a `debit` entry with `ref = $nonce` exists for `$c`, it may be reversed only by the attempt that made it: `op.debitId` equals that entry's id, **or** the nonce row exists with `idem_key = op.idemKey` and `debit_id` = that entry's id. Otherwise return `{reversed:false}` and write nothing. The `debitId` form keeps working after the nonce row was pruned (a handler that ran longer than the retention).
1. If a `reversal` entry with `ref = $nonce` exists for `$c`, return `{reversed:true, replay:true, entry, balance}`.
2. Otherwise insert the reversal of that debit:
   ```sql
   INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
   SELECT $entryId, $c, 'reversal', -d.amount, $nonce, b.balance - d.amount, $at
   FROM credit_entries d, (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b
   WHERE d.credit_id = $c AND d.kind = 'debit' AND d.ref = $nonce
   ```
   Then return `{reversed:true, replay:false, entry, balance}`. The `ref_once` unique index makes a second reversal impossible.
3. **No debit: write a tombstone** (when the nonce has no row yet):
   `INSERT OR IGNORE INTO credit_nonces (credit_id, nonce, proof_ts, idem_key, outcome, debit_id) VALUES ($c, $nonce, $proofTs, '', 'voided', NULL)`
   Then return `{reversed:false}`.
   - A `/credit/settle` for this nonce that arrives late (still in flight when the server gave up) then gets `credit_proof_replayed` at step 2. That happens before any deposit or debit.
   - The tombstone is written whether or not the credit exists.

### 6.5 Memory store

The memory store has the same semantics, and every method body is **synchronous**: no `await` between reading and writing. This gives it the same atomicity as the existing `consume`.

**State:**
- `credits: Map<creditId, {merchantId, publicKey, createdAt}>`
- `entries: Map<creditId, CreditEntry[]>` (append-only: never mutate or remove an element; return copies)
- `depositByCharge: Map<chargeId, CreditEntry>`
- `refs: Set<"creditId\nkind\nref">`
- `nonces: Map<"creditId\nnonce", {proofTs, idemKey, outcome, debitId}>`

**Behavior:**
- Balance, expiry and frozen are computed from `entries` and from the shared `charges` map on every call. There is no cached sum.
- `balanceAfter` is computed the same way.
- The conditional debit is an `if (balance >= price && exists && !expired && !frozen)` followed by a `push`, inside one synchronous block.
- Pruning iterates over `nonces` on each `settleCredit`. Pruning less often is also safe: it only keeps rows longer.

### 6.6 Why the money invariants hold

- **I1, balance ≥ 0.**
  - The only negative write is the debit. Its `WHERE b.balance >= $price` is evaluated inside an IMMEDIATE transaction, which serializes writers across processes; bun:sqlite is also synchronous within one process. The memory store has no `await` in that block.
  - As defense in depth, `CHECK (balance_after >= 0)` makes a wrong guard fail loudly.
- **I2, balance = Σ entries.** This holds by definition: no balance is stored. The triggers forbid UPDATE and DELETE. `balance_after` is an audit snapshot, and the tests check it equals the prefix sum.
- **I3, no double credit.** A charge can be credited only through `settleCredit`, which is guarded twice:
  - `credit_entries_deposit_once`.
  - The conditional `consumed_at` UPDATE, which is shared with per-call `/settle`.

  Webhooks only set flags on charges; they never credit anything.
- **I4, no double debit.**
  - A nonce debits at most once **forever**, through `credit_entries_ref_once`, whose rows are never deleted.
  - An Idempotency-Key retry returns the stored entry.
  - Any other reuse is `credit_proof_replayed`.

---

## 7. Server SDK (`packages/server`)

### 7.1 Route options

```ts
export interface CreditRouteOptions {
  /** Deposit (and top-up) amount in centavos. Must be >= the route amount. */
  deposit: string | number
  /** Also offer per-call exact Pix in the 402. Default false (route price may be below the PSP minimum). */
  perCall?: boolean
  /** Description of the deposit charge. Default "Crédito pré-pago". Max 140 chars. */
  description?: string
}
export interface PaywallRoute { /* existing fields */ credit?: CreditRouteOptions }
```

`validateRoute(route)` gains these checks, and its signature does not change:
- `credit.deposit` must be a valid amount.
- `Number(deposit) >= Number(amount)`.
- `route.resource` must be `undefined` when `credit` is set.
- `perCall` must be a boolean when present.
- `description` must be at most 140 characters.

Any failure throws `Px402Error("invalid_request")`.

### 7.2 `handle()` dispatch

The existing code stays in place. Only two branches are added:

```
amount = validateRoute(route); HEAD/OPTIONS; resourceUrl; 414; resource      (unchanged)
header === null:
   route.credit ? creditOffer(resource, amount, route, clientIp, "payment_required")
                : createCharge(...)                                          (unchanged)
decodePaymentPayload -> invalid_header                                       (unchanged)
route.credit && payload.accepted.scheme === CREDIT_SCHEME -> creditPay(...)
otherwise -> the existing exact path, byte for byte (a credit payload on a non-credit route
             still gets 400 invalid_payload from PixPaymentPayloadSchema)
```

- **`createCharge` refactor.** `createCharge` may be split into a pure `postCharge(resource, amount, description)` and its wrapper. Paywall vectors and tests must stay byte-identical.
- **Deposit rebuild.** It is a **new** function, `rebuildDepositRequirements(accepted.extra.deposit, originRoot)`. The exact path's rebuild is **not** refactored.
  - `resourceUrl` is the origin root, from the server. `amount`, `payTo`, `provider`, `maxTimeoutSeconds`, `chargeId`, `brCode`, `brCodeBase64?` and `expiresAt` come from the client.
  - `amount` is **not** the current route's `credit.deposit`: a paid deposit may be presented on any credit route of the origin (3.1), and routes may ask for different deposits. This is safe because the facilitator's `runChecks` compares it with its own charge record (merchant, amount, `resourceUrl` = origin root, payee, BR Code, expiry), it credits the record's amount, and a consumed charge is refused.
  - It builds the same key order.

### 7.3 `creditPay`

1. **Parse.** `CreditPaymentPayloadSchema.safeParse(payload)` → 400 `invalid_payload` (the existing `badHeader`). A `deposit` without `accepted.extra.deposit` also gets 400 `invalid_payload`.
2. **Requirements.**
   - `{scheme:"credit", network, amount: <route price>, asset, payTo: accepted.payTo, maxTimeoutSeconds: accepted.maxTimeoutSeconds, extra:{paymentFlow:"upfront", resourceUrl, deposit?}}`.
   - `resourceUrl` comes from the existing `resourceUrlFor`.
   - `deposit` is rebuilt as in 7.2, with `originRoot = new URL("/", resourceUrl).href`.
3. **Settle.** `POST /credit/settle` with body `{x402Version:2, method: request.method.toUpperCase(), paymentPayload: payload, paymentRequirements}` and header `Idempotency-Key: crypto.randomUUID()`.
   - Transport errors, timeouts and 5xx are retried **2 more times with the same key**.
   - `reverse()` sends that same key, so it can only undo this request's own debit.
4. **Answer mapping.**

| Facilitator answer | Paywall result |
|---|---|
| 200 `success:true`, with valid `readCreditReceiptInfo`, `amount === price` and a non-empty `transaction` | `{type:"credit", …}` (7.4) |
| 200 or 400 `success:false`, reason `settlement_pending` | 402, the body and `PAYMENT-REQUIRED` both set to the rebuilt offer (`accepts:[requirements]`, `error:"settlement_pending"`), `Retry-After`, and a failing `PAYMENT-RESPONSE`. This mirrors `failureResponse`. |
| reason `credit_insufficient`, `credit_expired` or `credit_not_found` | `creditOffer(resource, amount, route, clientIp, reason, failure)`: a **new** deposit charge (plus exact when `perCall`), the per-IP cap, and `PAYMENT-RESPONSE` = the facilitator's failure with only `extensions.credit.info` whitelisted |
| any other reason (`credit_frozen`, `credit_proof_*`, `amount_mismatch`, `pay_to_mismatch`, `requirements_mismatch`, `charge_*`, `invalid_*`) | 402 `{"error":reason}` and a failing `PAYMENT-RESPONSE`, with **no** `PAYMENT-REQUIRED`. This is the existing treatment of a refused charge. |
| transport error, timeout or 5xx after retries; an unparseable answer; any status other than 200, 400 or 401; a success that breaks the checks above | **best-effort `reverse()`** (6.4: reverses the debit or tombstones the nonce), then 502 `facilitator_error` with a failing `PAYMENT-RESPONSE` |
| 401 | the existing `unauthorized()` (500) |

**No chargeId lock is taken on the credit path.** The atomic store operation is the only arbiter. Two requests that resend the same deposit each pay with their own debit, so the design is also safe with several server instances.

### 7.4 The credit result variant

```ts
export type PaywallResult =
  | { type: "response"; response: Response }
  | { type: "paid"; /* unchanged */ }
  | {
      type: "credit"
      /** Debit entry id (the receipt's transaction). */
      transaction: string
      /** Centavos debited (the route price). */
      amount: string
      credit: CreditReceiptInfo
      finalize(response: Response): Promise<Response>
      release(): void
    }
```

**`finalize(response)`.** Only the first call to `finalize` or `release` acts.
- **2xx:** set `PAYMENT-RESPONSE` to `{success:true, transaction, network:"pix:br", amount, extensions:{credit:{info: credit}}}` and return the response with the same status and body.
- **3xx:** cancel the body, `await reverse()`, and return 500 `unexpected_error`. This is the existing rule: a redirect is never delivered as paid.
- **Anything else (4xx, 5xx):** `await reverse()` and return the response unchanged, with no receipt.

**`release()`:** if `finalize` has not run, start `reverse()` without awaiting it, and log any failure.

**Implementation note.** A `finalize` that comes after `release` (the debit is already being reversed) turns a 2xx or 3xx into 500 `unexpected_error` instead of delivering it, so the resource is never handed out unpaid; a 4xx or 5xx passes through. A `/credit/settle` refusal without an `errorReason` is treated as an unparseable answer (reverse, then 502). A 401 after a failed attempt reverses first, because the earlier attempt may have committed.

**`reverse()`:**
- `POST /credit/reverse` with `{x402Version:2, publicKey, nonce, timestamp}` taken from the payload, plus `transaction` (the debit id) when the settle succeeded, and the settle's `Idempotency-Key` header. It is retried 2 more times on transport errors and 5xx.
- It runs at most once per request.
- A failure is logged with `console.error`. It never throws into the response.

**Hono adapter (`hono.ts`):**

```ts
export type Px402Variables = { px402: { chargeId: string; amount: string; credit?: CreditReceiptInfo } }
// after `if (result.type === "response") return result.response`:
c.set("px402", result.type === "credit"
  ? { chargeId: result.transaction, amount: result.amount, credit: result.credit }
  : { chargeId: result.chargeId, amount: result.amount })
```

The rest of the middleware (`release` on a throw, `finalize` otherwise) is unchanged.

Adding the variant would break `tsc` in `spec/test-vectors/generator/paywall.ts`: line 486 types `held` as `Extract<…{type:"paid"}>`, and the else branch reads `result.chargeId`. WP2 adds an `else if (result.type === "credit") throw new Error("credit results are not part of the paywall vectors")` branch there. The generated output is unchanged.

---

## 8. Debit timing and reversal rules

| Moment | Rule |
|---|---|
| Before the handler | The debit, plus the deposit when present, **commits before the handler runs**. The handler is reached only after `success:true`. |
| Handler returns 2xx | The debit stands, and the receipt is attached. |
| Handler returns 4xx/5xx, a 3xx (sent as 500), or throws | The server calls `/credit/reverse`. A `reversal` entry restores the price. **A deposit is never reversed**: the client bought credit, not this response. |
| A streamed 2xx body fails later | The debit stands, as with per-call settle today. |
| `/credit/settle` outcome unknown (timeout or 5xx after retries) | `reverse()` either reverses the committed debit or tombstones the nonce, so a late commit is refused. The server answers 502 and the handler does not run. |
| `reverse()` itself fails, or the server crashes after the debit | The debit stands and the failure is logged. **The client loses at most one call's price; the seller loses nothing.** This is documented, and no retry queue is added. |

**Why debit before the handler and not after:**
- Settling after the handler (verify → handler → settle) would let all 100 concurrent calls run the handler, with 60 of them then failing to settle. Their side effects would happen unpaid.
- With debit first, the atomic store operation alone decides who runs.

---

## 9. Idempotency rules

| Operation | Key | Behavior |
|---|---|---|
| `/credit/settle` retried by the server | The `Idempotency-Key` (one UUID per incoming request), stored in `credit_nonces.idem_key` | The same nonce and the same key give the **same** answer: a success returns the stored entry and its `balance_after`; a refusal returns the stored reason. One entry at most. |
| The same proof with another key (the client or an attacker resends) | The nonce | `credit_proof_replayed`. Nothing is written apart from what already existed. |
| A deposit resent (lost response, a pending deposit retried on another route, a webhook or settle retry) | `chargeId` | Applied at most once: `credit_entries_deposit_once` plus the conditional consume. A resend **into the same credit** is a replay (the debit still happens, and `deposit` appears in the receipt). Into another credit, or as per-call `/settle`, it gets `charge_already_consumed`. |
| `/credit/reverse` | `(creditId, nonce)`, bound to the settle's `Idempotency-Key` (or its debit id) | At most one reversal per debit, through `credit_entries_ref_once`, and only by the attempt that made the debit. A repeat returns the same `transaction`. With no debit it writes a tombstone. |
| Webhooks | the existing envelope id | They only change charge flags (`paid`, `disputed`, `refunded`) and never write the ledger. |

---

## 10. Replay store and clock window

- **Window.**
  - The proof `timestamp` must be within ±`proofWindowSeconds` (default 60 s) of facilitator time.
  - It is checked **inside** the store transaction, using the same `at` that drives pruning, and only for a nonce that has no row yet: a same-key retry is answered from its row first (section 6.3).
- **Burned nonces.**
  - A row is written to `credit_nonces` for every proof that reaches the store, meaning its signature verified.
  - This holds even when the debit is refused, so the server never accepts the same unique id twice.
  - It also holds for a deposit refused before the store (`settlement_pending`, `charge_expired`, …): the facilitator passes that refusal to `settleCredit` as `preRefusal`.
- **Bound.**
  - Rows with `proof_ts < at − (window + 300 s)` are deleted at the start of each `settleCredit`.
  - The table therefore holds at most about 6 minutes of signature-valid attempts.
- **Why pruning cannot reopen a replay.**
  - A replayed proof carries the same `timestamp`, because the timestamp is signed.
  - A row is pruned only when `proof_ts < at₁ − W − S`. A later attempt is accepted only when `proof_ts ≥ at₂ − W`.
  - So a pruned proof can only be accepted again if the clock moved back by more than S = 300 s between two transactions.
  - Independently, `credit_entries_ref_once` (never pruned) makes a second **debit** with one nonce impossible.
- **Clock skew.**
  - There is no clock sync.
  - When a client gets `credit_proof_expired`, it re-signs **once** with a fresh timestamp and then gives up with that error.
  - A client whose clock is more than 60 s off cannot use credit. Correcting the offset from the `Date` header is out of scope.
- **Signature malleability does not matter.** Uniqueness is keyed on the signed `nonce`, never on the signature bytes.

---

## 11. Expiry of unused credit

- `expiresAt = max(at of deposit entries) + ttlSeconds`. The default is 30 days, and the value is derived, never stored.
- After it passes, debits get `credit_expired`, and the 402 offers a deposit.
- **A new deposit with the same key revives the credit** and extends `expiresAt`. The old balance becomes usable again.
- Expired balance is not refunded and not deleted. The money is already in the seller's account; any refund is between buyer and seller, off-protocol. Ledger rows are never deleted.

---

## 12. Dispute and refund freeze

- **Freezing is derived.** A credit is frozen as soon as **any** of its deposit charges has `disputed_at` or `refunded_at` set.
  - Those flags are already written by the PSP webhook (`/webhooks/pix` → `applyState` → `markDisputed`/`markRefunded`) and by `applyState` in `/settle` and `/credit/settle`.
  - They are written whether the charge was consumed or not.
- **A frozen credit:**
  - Debits get `credit_frozen`. The server answers 402 `{error}` with no offer.
  - A deposit into it is refused **before** consuming, so the paid charge stays usable. The client may deposit it under a new key.
  - The whole credit freezes, and the design fails closed.
- **Out of scope:**
  - Unfreezing.
  - Partial freezes.
  - Detecting disputes without webhooks: deposit charges are not polled after they are consumed.

---

## 13. Client (`packages/client`, `wrapFetch`)

### 13.1 Options and policy

```ts
export interface PaymentPolicy {
  maxPerRequest?: number   // unchanged; applies to per-call exact only
  maxTotal?: number        // unchanged; deposits count toward it
  allowedOrigins?: string[]
  /** Centavos per credit deposit or top-up. Default 2000 (R$ 20,00). Used only when `credit` is set. */
  maxDeposit?: number
  /** Centavos: the most one credit call may debit; signed as maxAmount. Default 100 (R$ 1,00). Used only when `credit` is set. */
  maxCreditPerCall?: number
}
export interface CreditReceiptEvent {
  origin: string; transaction: string; debited: string
  creditId: string; balance: string; expiresAt: string
  deposit?: { chargeId: string; amount: string }
}
export interface CreditOptions { onReceipt?: (event: CreditReceiptEvent) => void }
export interface WrapFetchOptions { /* existing fields */ credit?: CreditOptions }
```

**Credit is off by default.**
- Credit turns on when `credit` is present; `credit: {}` is enough.
- When it is absent, `paidFetch` runs today's code, **byte for byte**. The client-transcripts vectors prove this.

**`spent` accounting:**
- A deposit adds to `spent` and is checked against `maxTotal` when the payer is called, exactly like a per-call payment.
- Debits never add to `spent`, because their money was already counted at deposit.
- `maxPerRequest` does not apply to deposits. `maxCreditPerCall` limits debits.

### 13.2 What the client stores

This state is per origin and **in memory only**:

| Field | Purpose |
|---|---|
| `keyPair` | Ed25519 key from `generateCreditKey()`, with a **non-extractable** private key. One key per origin, so buyers cannot be linked across sellers. |
| `publicKey` | base64url form of the public key |
| `routes: Map<"METHOD origin+pathname", CreditPaymentRequirements>` | Routes that offered credit, with that offer minus `extra.deposit`. Vouchers are sent pre-emptively only to these routes. |
| `pendingDeposit?: {accepted, chargeId}` | A paid deposit not yet confirmed by a receipt |
| `depositing?: Promise<void>` | A deposit in flight. This is the single-flight guard. |
| `depositEpoch` | A counter bumped by every receipt that carries `info.deposit`. Each attempt records it when signed. |
| `creditId?`, `balance?`, `expiresAt?` | Taken from the last receipt. Informational only. |

When the process ends, the key is lost, and so is access to the unused balance. That loss is bounded by `maxDeposit`. Persistence is out of scope.

### 13.3 Algorithm and fallback order

For `paidFetch(input, init)` with credit on:

1. If the caller set `PAYMENT-SIGNATURE` → the existing `resume`, unchanged.
2. **Known route** (it is in `routes` and the origin has a key): send a credit attempt right away. The attempt is a `deposit` if `pendingDeposit` is set, otherwise a `voucher`. See 13.4 for how answers are handled.
3. **Otherwise** send the request plain. A non-402, or a 402 without `PAYMENT-REQUIRED`, is returned as today.
4. **A 402 that holds a `credit` entry** (`CreditPaymentRequirementsSchema` with `extra.deposit` present):
   1. **Safety checks.** These run synchronously; a failure **throws**, exactly as per-call does.
      - The 402 was not reached through a redirect.
      - `offer.extra.resourceUrl === required.resource.url` and has the request's origin.
      - `offer.extra.resourceUrl === canonicalRequestUrl(request.url)`, the URL the client signs. On a mismatch the client takes the `exact` entry when there is one (step 5), and otherwise throws `policy_exceeded` with reason `resource_url_mismatch`. Either way no deposit is paid.
      - `deposit.extra.resourceUrl === new URL("/", request.url).href` and `deposit.payTo === offer.payTo`.
      - `allowedOrigins` allows the origin.
      - The BR Code asks for exactly `deposit.amount`, unless `payer.paysBrCode === false`. Dynamic codes follow the existing rule.
   2. **Policy check.** These also run synchronously; a failure is **not** thrown, it leads to step 5.
      - `offer.amount <= maxCreditPerCall`.
      - `deposit.amount <= maxDeposit`.
      - `spent + deposit.amount <= maxTotal`.
   3. Remember the route.
      - If the origin already has a credit that has produced a receipt and is not frozen, and this offer's `error` is `payment_required`, send a **voucher** first.
      - Otherwise **deposit**: create a key if needed (the same key is reused for top-ups, so the deposit lands in the same credit), run `spent += deposit`, call `payer.pay(deposit)`, call `onPayment`, set `pendingDeposit`, and send the deposit attempt.
      - **Single flight:** while `depositing` is set, other calls to the origin await it and then send a voucher. They never pay a second deposit.
      - **Late refusals:** a top-up refusal of an attempt signed before a deposit landed (its `depositEpoch` is older than the origin's) is answered with a voucher first, not a deposit. Its 402 may arrive after another call's top-up has finished.
5. **Fallback.**
   - If the 402 also has a valid `exact` entry, hand it to the existing per-call code. This is the current 402 handling, moved as-is into `handle402(request, response)`.
   - Otherwise throw `policy_exceeded` with reason `max_credit_per_call`, `max_deposit` or `max_total`, whichever check failed first.
6. **A 402 with no credit entry** → `handle402` (today's behavior).

### 13.4 Answers to a credit attempt

- **Every attempt is signed fresh:** new nonce, `timestamp = floor(now()/1000)`, `redirect: "manual"`. A redirect throws `policy_exceeded` with reason `redirected`, like today.

| Answer | Client action |
|---|---|
| 2xx with a credit receipt | Update `creditId`, `balance` and `expiresAt`. If `info.deposit.chargeId === pendingDeposit.chargeId`, clear `pendingDeposit`. Fire `onReceipt`. Return the response. |
| Other 2xx, 4xx except 400 `invalid_payload`, 5xx | Return the response unchanged. The server has already reversed the debit, and the deposit stays pending until a receipt confirms it. |
| 400 `invalid_payload` on a voucher | The route is not a credit route anymore: forget it and send the request plain **once** (back to step 3). |
| 402 `settlement_pending` | Retry with a **fresh proof** after `max(Retry-After, backoff)`, using the existing `retry` options and `maxWaitMs`. This loop is separate; the existing `retryLoop` is not touched. |
| 402 `credit_insufficient`, `credit_expired` or `credit_not_found` with an offer | Step 4 with that 402: top up with the same key, or fall back to per-call. |
| 402 `credit_frozen` | Drop the origin's state, so a new key is used next time. A paid `pendingDeposit` is **not** dropped: the store refused it before consuming the charge (section 12), so it moves to a fresh state with a new key and is resent at once as a deposit under that key, never paid again. Without one, send the request plain once. A second `credit_frozen` in the same call throws, and the pending deposit stays pending. |
| 402 `credit_proof_expired` | Re-sign once. If it happens again, throw. |
| 402 `charge_already_consumed`, `charge_expired`, `charge_failed`, `charge_refunded` or `charge_disputed` on a deposit | Clear `pendingDeposit` and throw that code. |
| Any other 402 refusal | Throw `Px402Error(reason)` when `isPx402ErrorCode(reason)`, else `payment_rejected`. This is the existing pattern. |

**Limits per call:**
- One call pays **at most one** deposit.
- It sends at most 4 credit attempts, not counting `settlement_pending` polling, and at most 4 plain sends. Past either cap it throws `payment_rejected` with reason `max_credit_attempts`.

**Implementation notes.**
- With `credit` set, `policy.maxCreditPerCall` must be a positive integer (it is signed as `maxAmount`); otherwise `wrapFetch` throws `invalid_request`.
- A safety-check failure in step 4.1 throws `policy_exceeded` with reason `resource_origin_mismatch` (offer or deposit URL), or `invalid_payment_requirements` with reason `deposit_pay_to_mismatch`.
- While `pendingDeposit` is set, any credit 402 offer for that origin resends the pending deposit instead of paying a new one, and a call to a known route waits for an in-flight deposit before it sends.
- The policy checks of step 4.2 run even when only a voucher would be sent. Near `maxTotal`, a new route therefore falls back or throws although balance is left.
- `onPayment` for a deposit gets the first deposit attempt's header as `paymentSignature`; it is only valid within the proof window.
- If `payer.pay` throws after the money moved, the deposit is not remembered as pending: the loss is at most `maxDeposit`.

---

## 14. Demo: `bun run demo:credit`

The script is `apps/demo-client/src/credit.ts`, wired as root script `"demo:credit": "bun apps/demo-client/src/credit.ts"`.

It runs everything in one process:
- The mock PSP.
- `createFacilitator({credit:{}, store: memoryStore(), ...})` with the webhook sink connected.
- A small Hono seller defined in the script, which leaves `demo-server` untouched: `GET /cotacao`, `pix({amount: 5, credit:{deposit: 2000}})`.
- A buyer using `wrapFetch(loggingFetch(defaultFetch), {payer, credit:{onReceipt}, policy:{maxDeposit:2000, maxCreditPerCall:10, maxTotal:5000, allowedOrigins:[seller]}})`.
- A payer that calls `mock.simulatePayment` after 500 ms, so one `settlement_pending` wait is visible.

Expected output, in Portuguese like the other demos:

1. Call 1: 402 with the credit offer, then a R$ 20,00 deposit, then 200 with balance R$ 19,95.
2. Calls 2 to 400: each sends a voucher and gets a 200, with no 402 and no Pix. The demo prints one line per call for calls 2 to 5, every 50th call and calls 396 to 400, so the balance is seen falling; call 400 shows balance R$ 0,00.
3. Call 401: 402 `credit_insufficient`, a top-up deposit of R$ 20,00 with the **same** `creditId`, then 200 with balance R$ 19,95.
4. Replay: the demo resends call 400's `PAYMENT-SIGNATURE` verbatim and gets 402 `credit_proof_replayed`.
5. Summary from `GET /credit/:creditId`:
   - 2 deposits, 401 debits.
   - Σ entries = balance = 1995.
   - Exactly 2 PSP charges paid (`mock.calls`).
   - The buyer's `spent` is 4000.
   - A comparison line: per-call would have needed 401 Pix charges, each at least R$ 1,00.

   Every one of these numbers is also checked: the demo exits 1 if any differs.

---

## 15. Tests mapped to invariants

- **Store tests** are parameterized over `memoryStore()` and `bunSqliteStore(":memory:")`, the way the existing `backends` are.
- **App tests** drive `app.fetch` with the mock PSP and an injectable `now`.

| # | Invariant | Tests (file) |
|---|---|---|
| I1 | Balance never goes below zero | Deposit 2000, then 100 concurrent `/credit/settle` calls at price 50 with distinct nonces (`Promise.all`): exactly 40 succeed, 60 get `credit_insufficient`, final Σ is 0 (facilitator `credit-app.test.ts`). The same scenario end to end, through Hono, paywall and facilitator: 40 × 200, 60 × 402, handler ran exactly 40 times (`credit-e2e.test.ts`). SQLite: a raw insert with `balance_after < 0` throws. |
| I2 | balance = Σ entries; append-only | A seeded random sequence of deposits, debits, replays and reversals: after every step `getCredit().balance === Σ listCreditEntries().amount`, and each `balanceAfter` equals the prefix sum. SQLite `UPDATE`/`DELETE` on `credit_entries` throw (`credit-store.test.ts`). |
| I3 | A deposit is credited at most once per charge | The same `chargeId` ×10 concurrently with the same key: 1 deposit entry. The same charge with another key: `charge_already_consumed`. A PAID webhook redelivered: the ledger is unchanged. `/settle` (exact) after a deposit, and a deposit after `/settle`: `charge_already_consumed`. Per-call `/settle` on a deposit charge with any `Idempotency-Key`: never a replay success. |
| I4 | No double debit; retries are idempotent | Lost first response (a stub drops it): the retry with the same key returns the same `transaction` and leaves one entry, also when the retry arrives after the proof window (`credit-regressions.test.ts`, `credit-regressions-e2e.test.ts`). The same proof with a new key: `credit_proof_replayed`. A proof refused as insufficient, replayed after a top-up: `credit_proof_replayed`. |
| I5 | The handler never runs unpaid | Facilitator 5xx, timeout, garbage, 404 (credit off) or refusal: the handler spy count is 0. The server answers 502 or 402 (`packages/server/test/credit.test.ts`). |
| I6 | The debit stands only if the handler delivered | A replayed, delivered voucher whose settle answers are lost: its reverse carries the replay's key and the delivered debit stands; a reverse under another key or a forged debit id writes nothing (`credit-regressions*.test.ts`). Handler 500, 404, 302 (sent as 500) or throws: `/credit/reverse` was called once and the balance is restored. `finalize` and `release` both called: one reversal. Settle times out after the commit: `reverse` restores the balance. Reverse before a late settle: the late settle gets `credit_proof_replayed` and no entry is written. A deposit request whose handler fails: the deposit stays, the debit is reversed. |
| I7 | A stolen credential is useless; fails closed | The victim's `publicKey` with an attacker's signature: `credit_proof_invalid`. Each signed field tampered (method, path, query, payTo, maxAmount, chargeId, timestamp, nonce): invalid. A proof for `GET /a` sent to `POST /a` or `GET /b`: invalid. A 42-character key, an 85-character signature, bad base64, an unknown `type`, an extra payload key, a nonce of 21 characters: 400 `invalid_payload` and no store write. An unknown key: `credit_not_found` with an offer. |
| I8 | Clock window | `timestamp` at now−61 s and now+61 s: `credit_proof_expired`. now−59 s passes. The check inside the store is exercised with a direct `settleCredit` call. |
| I9 | The replay store is bounded | Advance `now` past window + 300 s: the old nonce rows are gone (count query), and the old proof is still refused by the window. |
| I10 | Freeze | Deposit, then `mock.simulateDispute`, then the webhook: the next voucher gets `credit_frozen`. The same with `simulateRefund`. A top-up into the frozen credit: refused, `charge.consumedAt === null`, and the same charge can then be deposited under a new key. |
| I11 | Expiry | At `lastDeposit + ttl`: `credit_expired`. A deposit after that revives the balance and extends `expiresAt`. |
| I12 | One seller only | A deposit at merchant A. The same key at merchant B: `credit_not_found`, and the `creditId`s differ. A's `payTo` sent to B: `pay_to_mismatch`. `GET /credit/:id` of A's credit with B's token: 404. |
| I13 | Price cap | Route price above the signed `maxAmount`: `amount_mismatch` and no entry. The client refuses an offer whose `amount` exceeds `maxCreditPerCall` (fallback or throw). |
| I14 | No regression; off by default | Every existing test file passes unmodified. `bun run vectors` changes only appended entries in `error-codes.json` and adds `credit/credit-proof.json`. `/supported` is byte-identical and `/credit/*` returns 404 without `credit`. `wrapFetch` without `credit`, facing `[exact, credit]`, pays per-call exactly as today; facing a credit-only 402 it throws `no_supported_requirements`. The Python suite passes. |
| I15 | Client: reuse, top-up, fallback, concurrency | The first call deposits. The second sends a voucher with no 402 (counted with a fetch spy). `credit_insufficient` tops up with the same key (same `creditId`). `maxDeposit` exceeded with exact offered: per-call. Without exact: `policy_exceeded`/`max_deposit`. 10 concurrent first calls: exactly 1 `payer.pay`. `spent` counts deposits only. `settlement_pending` retries use distinct nonces. A pending deposit is resent on another route and confirmed by `info.deposit` (`packages/client/test/credit.test.ts`), also on a route with a different `credit.deposit` (`credit-regressions-e2e.test.ts`). A late `credit_insufficient` after a concurrent top-up sends a voucher, not a second deposit. A top-up refused as `credit_frozen` is deposited under a new key. An offer whose URL is not the one the client signs is never paid. |
| I16 | Core canonical form | The message bytes match the vectors. Sign and verify round-trip. `verifyCreditProof` returns false and never throws on garbage. `creditIdFor` matches the vector (`packages/core/test/credit.test.ts`, `spec/test-vectors/credit-vectors.test.ts`). |

---

## 16. Vector additions

**Error codes.** `error-codes.json` gains the 7 codes of section 4.3, **appended at the end** in group `"credit"`. Nothing else in the existing files changes.

**The new file `spec/test-vectors/credit/credit-proof.json`.**
- It is added to `VECTOR_FILES` in `generate.ts` as `"credit/credit-proof.json"`.
- It lives in a **subdirectory** on purpose. Python's `test_every_vector_file_is_consumed` globs `spec/test-vectors/*.json` and compares the result with its own list. A new top-level file would break that existing test.

It contains:
- `area: "credit-proof"` and a `format` section with the rules of section 3.4 and 3.6.
- The seed rule: `seed = bytes 0x00..0x1f`, imported as PKCS#8 (`302e020100300506032b657004220420 || seed`).
- These cases:
  - `message/deposit` and `message/voucher`: the fields → the exact message text and its standard base64.
  - `sign/deposit` and `sign/voucher`: the seed and the fields → `publicKey` `A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg` and the signatures from section 3.3. Ed25519 is deterministic.
  - `credit-id/basic`: `loja1` with that key → `cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M`.
  - `verify/tampered-*`: one field changed → `false`.
  - `payload/invalid-*`: a short nonce, a 42-character key, a lowercase method, a `chargeId` with `\n`, an extra key, a wrong `type` → `{ok:false, errorCode:"invalid_payload"}`.
  - Positive controls `verify/valid-deposit|voucher` and `payload/valid-deposit|voucher`, so each invalid case differs from a passing one in exactly one field. The `payload/*` cases are whole `POST /credit/settle` bodies checked with `CreditSettleRequestSchema`.

**Replay and docs.** The new `spec/test-vectors/credit-vectors.test.ts` replays every case; the existing `vectors.test.ts` already checks that the committed file matches the generator. `spec/test-vectors/README.md` gains a row for the file, plus the note that Python does not consume `credit/` yet.

---

## 17. Out of scope

| Item | Note |
|---|---|
| Refund of unused or expired balance | The money is in the seller's PSP account. Refunds happen off-protocol; the ledger is the audit trail. |
| Cross-seller or pooled credit, transfers, payouts | Each would break the rule that one key means one credit at one merchant. |
| Delegating the credential | No sub-keys, key rotation, multi-device use or key recovery. |
| Persistence | No persisting the client key or a pending deposit across restarts. The loss is bounded by `maxDeposit`. |
| Freeze lifecycle | No unfreezing, no partial freezes, and no dispute detection without webhooks. |
| Signing more of the request | No request body signing and no RFC 9421 headers. Only method and URL are signed; TLS is assumed. |
| Pricing and deposit options | No metered or dynamic prices below the route price; the signed cap is a cap, not a meter. No client-chosen deposit amounts. No currencies other than BRL. |
| Clock handling | No clock offset correction from the `Date` header. |
| Python | No credit support in the Python SDK. Its client ignores `credit` entries and its server has no credit routes. Only the error-code list is updated. Python can add credit later cheaply, because all crypto runs in the facilitator. |
| A buyer-facing balance endpoint | `GET /credit/:id` is merchant-only. |
| Binding the deposit charge to a key before payment | An intercepted deposit `PAYMENT-SIGNATURE` can be raced by another key. This is the same bearer exposure as today's per-call signature. |

**Known costs:**
- A `perCall: true` route creates two PSP charges per 402.
- A failed reversal, or a server crash between debit and response, costs the client at most one call's price.

---

## Appendix A: alternatives rejected

| Alternative | Reason for rejecting it |
|---|---|
| Debit after the handler (verify → handler → settle) | Under concurrency, handlers run and their side effects happen before payment is decided. Debit-first is safer for the seller and costs the client at most one price if a reversal is lost. |
| Burning a nonce only when the debit succeeds | It contradicts "refuses to see twice": a refused proof could be replayed after a top-up. |
| Reusing the scheme name `batch-settlement` | Its semantics differ: there is no escrow or later redemption, and its default flow is `authorization`. A distinct name is honest. |
| `extra` on `SettlementResponse` | `extra` is not in the v2 `SettlementResponse`. The existing decoder strips it, and keeping it would need a forked schema. |
| Dispatching `/verify` and `/settle` on scheme | That touches the per-call code path. Separate endpoints keep it byte-identical. |
| A `charges.purpose` column | It needs `ALTER TABLE` and a change to `runChecks`. `resourceUrl` matching plus the shared consume-once already stop a deposit and a per-call charge from being swapped for one another. The one overlap, a per-call charge of a route at the origin root presented as a deposit, credits exactly what was paid for that charge and consumes it, so nothing is gained or lost. |
| A stored balance column | It is a second source of truth that can drift. `balance_after` is kept only as an audit snapshot under a `CHECK`. |

---

## Build plan

Historical: how the work was split when credit was built (all six work packages are merged). Kept as a record.

**Rules for every WP:**
- Each WP owns its listed files **exclusively**.
- No existing test file is edited.
- A WP is done when `bun test`, `bun run typecheck` and `bun run lint` pass on its branch. WP0 and WP4 must also pass `bun run test:python`.
- Contracts come from this document. A needed change goes through the WP0 owner, who amends this file.

**Merge order:** WP0, then WP1, WP2, WP3 and WP4 in parallel (any order), then WP5.

### WP0: Core (blocking, about 1.5 h)

**Files:**
- `packages/core/src/constants.ts` (append)
- `packages/core/src/credit.ts` (new)
- `packages/core/src/errors.ts` (append 7 codes)
- `packages/core/src/index.ts` (export)
- `packages/core/test/credit.test.ts` (new)
- `spec/test-vectors/generator/error-codes.ts` (group `"credit"` and 7 meanings)
- `spec/test-vectors/error-codes.json` (regenerated: appended entries only)
- `sdks/python/src/px402/errors.py` (append the same 7 codes in the same order)

**Delivers:** everything in section 4: constants, schemas, wire schemas for section 5, proof helpers and `readCreditReceiptInfo`.

**Done when:** I16 passes, and `git diff spec/test-vectors` shows only appended code entries.

### WP1: Facilitator ledger and endpoints (about 3 h, after WP0)

**Files:**
- `apps/facilitator/src/store.ts` (CreditLedger types and `isCreditLedger`)
- `apps/facilitator/src/stores/memory.ts`
- `apps/facilitator/src/stores/bun-sqlite.ts`
- `apps/facilitator/src/credit.ts` (new: `mountCredit(app, deps)` with the three routes and the check order of 5.1)
- `apps/facilitator/src/app.ts` (the `credit` option, the store guard, `/supported`, calling `mountCredit` with `authenticate`, `limit`, `readJson`, `checkContext`, `applyState`, `now`)
- `apps/facilitator/src/config.ts` and `src/index.ts` (`PX402_CREDIT=1`)
- `apps/facilitator/test/credit-store.test.ts` (new)
- `apps/facilitator/test/credit-app.test.ts` (new)

**Done when:** I1, I2, I3, I4, I7, I8, I9, I10, I11 and I12 pass at the facilitator level on both stores, and the existing facilitator tests are untouched and green.

### WP2: Server paywall credit path (about 2.5 h, after WP0)

**Files:**
- `packages/server/src/index.ts` (`PaywallRoute.credit`, `validateRoute`, the dispatch branches, the `credit` variant, an optional pure `postCharge` extraction)
- `packages/server/src/credit.ts` (new: `creditOffer`, `creditPay`, `rebuildDepositRequirements`, reverse)
- `packages/server/src/hono.ts` (`Px402Variables.credit`, setting the variable)
- `spec/test-vectors/generator/paywall.ts` (the `type === "credit"` narrowing only; output byte-identical)
- `packages/server/test/credit.test.ts` (new; uses a stub facilitator that speaks section 5)

**Done when:** I5, I6 and I13 (server side) pass, and so do the offer shape (3.1 and 3.2, `perCall` on and off, the IP cap taken once) and the error mapping table (7.3). `paywall-transcripts.json` is unchanged.

### WP3: Client credit path (about 3 h, after WP0)

**Files:**
- `packages/client/src/wrap-fetch.ts` (move the existing 402 handling into `handle402` without changing it; hook in credit when `options.credit` is set)
- `packages/client/src/credit.ts` (new: per-origin state, the algorithm of 13.3 and 13.4)
- `packages/client/src/types.ts` (policy fields, `CreditOptions`, `CreditReceiptEvent`)
- `packages/client/src/index.ts` (exports)
- `packages/client/test/credit.test.ts` (new; stub server)

**Done when:** I15 and the client part of I14 pass, and `client-transcripts.json` is unchanged.

### WP4: Vectors (about 1 h, after WP0)

**Files:**
- `spec/test-vectors/generator/credit.ts` (new)
- `spec/test-vectors/generate.ts` (add `"credit/credit-proof.json"`)
- `spec/test-vectors/credit/credit-proof.json` (generated)
- `spec/test-vectors/credit-vectors.test.ts` (new)
- `spec/test-vectors/README.md`

**Done when:** I16 passes from the vectors, the values in sections 3.3 and 3.5 match the vector file, and the Python suite is green.

### WP5: Demo, end to end and docs (about 2 h, after WP1, WP2 and WP3)

**Files:**
- `apps/demo-client/src/credit.ts` (new)
- the root `package.json` (add the `demo:credit` script only)
- `apps/demo-client/test/credit-e2e.test.ts` (new: the full-stack I1 run with 100 concurrent requests, the 400-call scenario, the 401st call getting a 402 and topping up, the freeze via `simulateDispute` and webhook, the per-call fallback, and off by default)
- `README.md` (a "Prepaid credit" section)
- `sdks/python/README.md` (one note: the new codes, no credit support yet)
- this document (flip the status line to "implemented")

**Done when:** `bun run demo:credit` prints the sequence in section 14 and exits 0, and the end-to-end suite is green on both stores.
