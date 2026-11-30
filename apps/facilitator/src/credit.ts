import {
  CREDIT_EXTENSION_KEY,
  CREDIT_NONCE_RETENTION_SLACK_SECONDS,
  CreditIdSchema,
  type CreditProofFields,
  type CreditReceiptInfo,
  CreditReverseRequestSchema,
  type CreditReverseResponse,
  CreditSettleRequestSchema,
  type CreditStatement,
  creditIdFor,
  errorBody,
  PIX_NETWORK,
  type Px402ErrorCode,
  type SettlementResponse,
  verifyCreditProof,
  X402_VERSION,
} from "@p-x402/core"
import type { PixChargeState } from "@p-x402/psp"
import type { Context, Hono, MiddlewareHandler } from "hono"
import { z } from "zod"
import { type CheckContext, type FacilitatorMerchant, runChecks } from "./checks"
import type { ChargeStore, CreditEntry, CreditLedger, CreditSettleOp } from "./store"

/** What the credit routes borrow from createFacilitator. */
export interface CreditDeps {
  store: ChargeStore & CreditLedger
  authenticate: (c: Context) => Promise<FacilitatorMerchant | undefined>
  limit: MiddlewareHandler
  readJson: (c: Context) => Promise<{ ok: true; value: unknown } | { ok: false }>
  checkContext: (merchant: FacilitatorMerchant, useCache: boolean) => CheckContext
  applyState: (id: string, state: PixChargeState) => Promise<void>
  now: () => number
  ttlSeconds: number
  proofWindowSeconds: number
}

/** Format of the Idempotency-Key header, as on POST /settle. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/

// Versions are a rule (200 invalid_x402_version), not a parse error, as in runChecks.
const LooseVersionsSchema = z.object({
  x402Version: z.unknown(),
  paymentPayload: z.object({ x402Version: z.unknown() }).loose(),
})

const entryId = (prefix: "dep" | "dbt" | "rev") =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`
const iso = (ms: number) => new Date(ms).toISOString()

/** Registers POST /credit/settle, POST /credit/reverse and GET /credit/:creditId. */
export function mountCredit(app: Hono, deps: CreditDeps): void {
  const { store, now } = deps
  const ttlMs = deps.ttlSeconds * 1000
  const windowMs = deps.proofWindowSeconds * 1000
  const nonceRetentionMs = windowMs + CREDIT_NONCE_RETENTION_SLACK_SECONDS * 1000
  const unauthorized = (c: Context) => c.json(errorBody("unauthorized"), 401)

  app.post("/credit/settle", deps.limit, async (c) => {
    const merchant = await deps.authenticate(c)
    if (!merchant) return unauthorized(c)
    const failure = (reason: Px402ErrorCode, status: 200 | 400 = 200, info?: CreditReceiptInfo) => {
      const body: SettlementResponse = {
        success: false,
        errorReason: reason,
        transaction: "",
        network: PIX_NETWORK,
      }
      if (info) body.extensions = { [CREDIT_EXTENSION_KEY]: { info } }
      return c.json(body, status)
    }

    const key = c.req.header("idempotency-key")
    if (key === undefined || !IDEMPOTENCY_KEY.test(key)) return failure("invalid_request", 400)
    const json = await deps.readJson(c)
    if (!json.ok) return failure("invalid_payload", 400)

    // 1. Versions, then the schema.
    const loose = LooseVersionsSchema.safeParse(json.value)
    if (!loose.success) return failure("invalid_payload", 400)
    if (
      loose.data.x402Version !== X402_VERSION ||
      loose.data.paymentPayload.x402Version !== X402_VERSION
    ) {
      return failure("invalid_x402_version")
    }
    const parsed = CreditSettleRequestSchema.safeParse(json.value)
    if (!parsed.success) return failure("invalid_payload", 400)
    const { method, paymentPayload, paymentRequirements: requirements } = parsed.data
    const payload = paymentPayload.payload

    // 2. Payee.
    if (
      requirements.payTo !== merchant.payTo ||
      paymentPayload.accepted.payTo !== requirements.payTo
    ) {
      return failure("pay_to_mismatch")
    }

    // 3. A deposit exactly when the server rebuilt one, naming the same charge.
    const depositRequirements = requirements.extra.deposit
    let chargeId = ""
    if (payload.type === "deposit") {
      if (
        depositRequirements === undefined ||
        paymentPayload.accepted.extra.deposit === undefined ||
        payload.chargeId !== depositRequirements.extra.chargeId
      ) {
        return failure("requirements_mismatch")
      }
      chargeId = payload.chargeId
    } else if (depositRequirements !== undefined) {
      return failure("requirements_mismatch")
    }

    // 4. Price cap. An unsafe integer price could not be summed exactly, so it is refused too.
    const price = Number(requirements.amount)
    if (!Number.isSafeInteger(price) || price > Number(payload.maxAmount)) {
      return failure("amount_mismatch")
    }

    // 5. No early window check: the store answers a same-key retry from its nonce row first and
    // only then checks the window, so a committed debit is never refused on its own retry.
    const proofTs = payload.timestamp * 1000

    // 6. Signature over server-owned values wherever one exists.
    const fields: CreditProofFields = {
      method,
      url: requirements.extra.resourceUrl,
      payTo: requirements.payTo,
      maxAmount: payload.maxAmount,
      chargeId,
      timestamp: payload.timestamp,
      nonce: payload.nonce,
    }
    if (!(await verifyCreditProof(payload.publicKey, fields, payload.signature))) {
      return failure("credit_proof_invalid")
    }

    // 7. The ledger is always addressed through this merchant.
    const creditId = await creditIdFor(merchant.id, payload.publicKey)

    // 8. Deposit charge checks, unchanged from /settle. A refusal here still burns the nonce.
    let deposit: CreditSettleOp["deposit"]
    let preRefusal: Px402ErrorCode | undefined
    if (payload.type === "deposit") {
      // Raw objects, so server-declared extra keys are compared exactly as /settle compares them.
      const raw = json.value as {
        paymentPayload: { accepted: { extra: { deposit: unknown } } }
        paymentRequirements: { extra: { deposit: unknown } }
      }
      const synthesized = {
        x402Version: X402_VERSION,
        paymentPayload: {
          x402Version: X402_VERSION,
          accepted: raw.paymentPayload.accepted.extra.deposit,
          payload: { chargeId },
        },
        paymentRequirements: raw.paymentRequirements.extra.deposit,
      }
      const result = await runChecks(deps.checkContext(merchant, false), synthesized)
      const observation = result.observation
      if (observation && "state" in observation && result.record) {
        await deps.applyState(result.record.id, observation.state)
      }
      if (result.ok || (result.reason === "charge_already_consumed" && result.record)) {
        const record = result.record
        if (!record) return failure("charge_not_found")
        deposit = { chargeId, amount: Number(record.amount), entryId: entryId("dep") }
      } else {
        preRefusal = result.reason
      }
    }

    // 9. One store transaction; `at` is taken right before it.
    const op: CreditSettleOp = {
      merchantId: merchant.id,
      creditId,
      publicKey: payload.publicKey,
      nonce: payload.nonce,
      proofTs,
      idemKey: key,
      at: now(),
      windowMs,
      nonceRetentionMs,
      ttlMs,
      price,
      debitId: entryId("dbt"),
      ...(deposit ? { deposit } : {}),
      ...(preRefusal !== undefined ? { preRefusal } : {}),
    }
    const result = await store.settleCredit(op)
    if (!result.ok) {
      const info: CreditReceiptInfo | undefined = result.credit && {
        creditId,
        balance: String(result.credit.balance),
        expiresAt: iso(result.credit.expiresAt),
      }
      return failure(result.reason, 200, info)
    }
    const info: CreditReceiptInfo = {
      creditId,
      balance: String(result.balance),
      expiresAt: iso(result.expiresAt),
    }
    if (result.deposit) {
      info.deposit = { chargeId: result.deposit.ref, amount: String(result.deposit.amount) }
    }
    const body: SettlementResponse = {
      success: true,
      transaction: result.debit.id,
      network: PIX_NETWORK,
      amount: String(-result.debit.amount),
      extensions: { [CREDIT_EXTENSION_KEY]: { info } },
    }
    return c.json(body)
  })

  app.post("/credit/reverse", deps.limit, async (c) => {
    const merchant = await deps.authenticate(c)
    if (!merchant) return unauthorized(c)
    // The key of the settle attempt being undone: only that attempt's debit can be reversed.
    const key = c.req.header("idempotency-key")
    if (key === undefined || !IDEMPOTENCY_KEY.test(key)) {
      return c.json(errorBody("invalid_request"), 400)
    }
    const json = await deps.readJson(c)
    if (!json.ok) return c.json(errorBody("invalid_payload"), 400)
    const parsed = CreditReverseRequestSchema.safeParse(json.value)
    if (!parsed.success) return c.json(errorBody("invalid_payload"), 400)
    const { publicKey, nonce, timestamp, transaction } = parsed.data
    const result = await store.reverseCredit({
      merchantId: merchant.id,
      creditId: await creditIdFor(merchant.id, publicKey),
      nonce,
      proofTs: timestamp * 1000,
      idemKey: key,
      ...(transaction !== undefined ? { debitId: transaction } : {}),
      at: now(),
      entryId: entryId("rev"),
    })
    const body: CreditReverseResponse = result.reversed
      ? { reversed: true, transaction: result.entry.id, balance: String(result.balance) }
      : { reversed: false }
    return c.json(body)
  })

  app.get("/credit/:creditId", deps.limit, async (c) => {
    const merchant = await deps.authenticate(c)
    if (!merchant) return unauthorized(c)
    const notFound = () => c.json(errorBody("credit_not_found"), 404)
    const id = CreditIdSchema.safeParse(c.req.param("creditId"))
    if (!id.success) return notFound()
    const credit = await store.getCredit(merchant.id, id.data, ttlMs)
    if (!credit) return notFound()
    const entries = await store.listCreditEntries(merchant.id, id.data)
    const body: CreditStatement = {
      creditId: credit.creditId,
      balance: String(credit.balance),
      frozen: credit.frozen,
      expiresAt: iso(credit.expiresAt),
      entries: entries.map((e: CreditEntry) => ({
        id: e.id,
        kind: e.kind,
        amount: String(e.amount),
        ref: e.ref,
        balanceAfter: String(e.balanceAfter),
        at: iso(e.at),
      })),
    }
    return c.json(body)
  })
}
