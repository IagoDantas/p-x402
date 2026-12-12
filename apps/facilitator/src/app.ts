import {
  CHARGE_TTL_SECONDS,
  CREDIT_PROOF_WINDOW_SECONDS,
  CREDIT_SCHEME,
  CREDIT_TTL_SECONDS,
  CreateChargeRequestSchema,
  createRateLimiter,
  errorBody,
  isPx402Error,
  PAID_GRACE_SECONDS,
  PIX_ASSET,
  PIX_ASSET_TRANSFER_METHOD,
  PIX_NETWORK,
  PIX_PAYMENT_FLOW,
  PIX_SCHEME,
  PixPaymentRequirementsSchema,
  Px402Error,
  type Px402ErrorCode,
  type SettlementResponse,
  type SupportedResponse,
  timingSafeEqual,
  type VerifyResponse,
  X402_VERSION,
} from "@p-x402/core"
import type { PixCharge, PixChargeState, PixProvider, PixWebhookEvent } from "@p-x402/psp"
import { type Context, Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { type CheckContext, type FacilitatorMerchant, runChecks } from "./checks"
import { mountCredit } from "./credit"
import { type ChargeRecord, type ChargeStore, isCreditLedger } from "./store"

export type { FacilitatorMerchant } from "./checks"
export type { ChargeRecord, ChargeStore, CreditLedger } from "./store"

/** JSON bodies above this size are refused with 413. */
export const MAX_BODY_BYTES = 64 * 1024
const DEFAULT_MERCHANT_RATE_LIMIT = { limit: 60, windowMs: 60_000 }
const DEFAULT_MAX_AMOUNT = 100_000
const DEFAULT_PSP_CACHE_MS = 1000
/** The PSP answer cache is cleared outright when it grows past this many charges. */
const PSP_CACHE_MAX_ENTRIES = 10_000

export interface FacilitatorOptions {
  provider: PixProvider
  store: ChargeStore
  merchants: FacilitatorMerchant[]
  now?: () => number
  /** Charge lifetime; raised to provider.minExpiresIn. Default 300. */
  chargeTtlSeconds?: number
  /** A paid charge stays consumable this long. Default 86400. */
  paidGraceSeconds?: number
  /** Per-merchant cap on POST /pix/charges. Default 60 per minute. */
  merchantRateLimit?: { limit: number; windowMs: number }
  /** Largest amount in centavos. Default 100000 (R$ 1.000,00). */
  maxAmount?: number
  /** Enables POST /dev/charges/:id/simulate-payment (merchant token required). Default false. */
  devSimulate?: boolean
  /** How long a non-PAID PSP answer is reused by /verify. 0 disables. Default 1000. */
  pspCacheMs?: number
  /** Turns on prepaid credit (/credit/*). The store must also implement CreditLedger. */
  credit?: {
    /** A credit is usable this long after its latest deposit. Default CREDIT_TTL_SECONDS. */
    ttlSeconds?: number
    /** ±window around facilitator time for credit proofs. Default CREDIT_PROOF_WINDOW_SECONDS. */
    proofWindowSeconds?: number
  }
}

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i
/** Format of the Idempotency-Key header on POST /settle. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/

function validateMerchants(merchants: FacilitatorMerchant[]) {
  if (merchants.length === 0)
    throw new Px402Error("invalid_request", "facilitator: at least one merchant is required")
  const ids = new Set<string>()
  const tokens = new Set<string>()
  for (const m of merchants) {
    if (!m.id || !m.token || !m.payTo) {
      throw new Px402Error(
        "invalid_request",
        "facilitator: merchant id, token and payTo must be non-empty",
      )
    }
    if (ids.has(m.id) || tokens.has(m.token)) {
      throw new Px402Error("invalid_request", "facilitator: merchant ids and tokens must be unique")
    }
    ids.add(m.id)
    tokens.add(m.token)
  }
}

export function createFacilitator(options: FacilitatorOptions): Hono {
  const { provider, store } = options
  const merchants = options.merchants.map((m) => ({ ...m }))
  validateMerchants(merchants)
  const now = options.now ?? Date.now
  const chargeTtl = Math.max(options.chargeTtlSeconds ?? CHARGE_TTL_SECONDS, provider.minExpiresIn)
  const paidGraceMs = (options.paidGraceSeconds ?? PAID_GRACE_SECONDS) * 1000
  const maxAmount = options.maxAmount ?? DEFAULT_MAX_AMOUNT
  const pspCacheMs = options.pspCacheMs ?? DEFAULT_PSP_CACHE_MS
  const credit = options.credit && {
    ttlSeconds: options.credit.ttlSeconds ?? CREDIT_TTL_SECONDS,
    proofWindowSeconds: options.credit.proofWindowSeconds ?? CREDIT_PROOF_WINDOW_SECONDS,
  }
  if (credit) {
    if (!isCreditLedger(store)) {
      throw new Px402Error(
        "invalid_request",
        "facilitator: credit needs a store with a credit ledger",
      )
    }
    for (const value of [credit.ttlSeconds, credit.proofWindowSeconds]) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Px402Error(
          "invalid_request",
          "facilitator: credit ttlSeconds and proofWindowSeconds must be positive integers",
        )
      }
    }
  }
  const limiter = createRateLimiter({
    ...(options.merchantRateLimit ?? DEFAULT_MERCHANT_RATE_LIMIT),
    now,
  })

  // PSP-call coalescing per chargeId.
  const inflight = new Map<string, Promise<PixChargeState>>()
  const cache = new Map<string, { state: PixChargeState; at: number }>()

  function observe(id: string, useCache: boolean): Promise<PixChargeState> {
    const pending = inflight.get(id)
    if (pending) return pending
    if (useCache && pspCacheMs > 0) {
      const hit = cache.get(id)
      if (hit && now() - hit.at < pspCacheMs) return Promise.resolve(hit.state)
    }
    const call: Promise<PixChargeState> = provider
      .getCharge(id)
      .then((state) => {
        // A call detached by forget() must not cache its (possibly stale) answer.
        if (inflight.get(id) !== call) return state
        if (state.status !== "PAID" && pspCacheMs > 0) {
          if (cache.size > PSP_CACHE_MAX_ENTRIES) cache.clear()
          cache.set(id, { state, at: now() })
        } else {
          cache.delete(id)
        }
        return state
      })
      .finally(() => {
        if (inflight.get(id) === call) inflight.delete(id)
      })
    inflight.set(id, call)
    return call
  }

  // The charge may have changed at the PSP: drop the cached answer and stop sharing older in-flight calls.
  function forget(id: string) {
    cache.delete(id)
    inflight.delete(id)
  }

  // Writes what the PSP reported. markPaid never overwrites; flags are sticky.
  async function applyState(id: string, state: PixChargeState) {
    const t = now()
    if (state.status === "PAID") {
      const pspPaidAt = state.paidAt === undefined ? Number.NaN : Date.parse(state.paidAt)
      await store.markPaid(id, Number.isFinite(pspPaidAt) ? Math.min(pspPaidAt, t) : t)
    } else if (state.status === "UNDER_DISPUTE") {
      await store.markDisputed(id, t)
    } else if (state.status === "REFUNDED") {
      await store.markRefunded(id, t)
    }
  }

  // Compares against every merchant so timing does not reveal which one matched.
  async function authenticate(c: Context): Promise<FacilitatorMerchant | undefined> {
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1] ?? ""
    const results = await Promise.all(merchants.map((m) => timingSafeEqual(token, m.token)))
    let found: FacilitatorMerchant | undefined
    results.forEach((ok, i) => {
      if (ok && token !== "") found = merchants[i]
    })
    return found
  }

  async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
    try {
      return { ok: true, value: JSON.parse(await c.req.text()) }
    } catch {
      return { ok: false }
    }
  }

  const limit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json(errorBody("invalid_request", "body too large"), 413),
  })
  const unauthorized = (c: Context) => c.json(errorBody("unauthorized"), 401)

  function checkContext(merchant: FacilitatorMerchant, useCache: boolean): CheckContext {
    return {
      provider,
      store,
      merchant,
      now,
      paidGraceMs,
      chargeTtlSeconds: chargeTtl,
      observe: (id) => observe(id, useCache),
    }
  }

  const app = new Hono()

  app.onError((error, c) => {
    console.error("facilitator: unexpected error", error)
    return c.json(errorBody("unexpected_error"), 500)
  })

  app.get("/supported", (c) => {
    const body: SupportedResponse = {
      kinds: [
        {
          x402Version: X402_VERSION,
          scheme: PIX_SCHEME,
          network: PIX_NETWORK,
          extra: {
            paymentFlow: PIX_PAYMENT_FLOW,
            assetTransferMethod: PIX_ASSET_TRANSFER_METHOD,
            provider: provider.name,
          },
        },
        ...(credit
          ? [
              {
                x402Version: X402_VERSION,
                scheme: CREDIT_SCHEME,
                network: PIX_NETWORK,
                extra: {
                  paymentFlow: PIX_PAYMENT_FLOW,
                  proofWindowSeconds: credit.proofWindowSeconds,
                },
              },
            ]
          : []),
      ],
      extensions: [],
      signers: {},
    }
    return c.json(body)
  })

  app.post("/pix/charges", limit, async (c) => {
    const merchant = await authenticate(c)
    if (!merchant) return unauthorized(c)
    const invalid = (message: string) => c.json(errorBody("invalid_request", message), 400)

    // Validate before touching the cap or the PSP.
    const json = await readJson(c)
    if (!json.ok) return invalid("body is not JSON")
    const parsed = CreateChargeRequestSchema.safeParse(json.value)
    if (!parsed.success) return invalid("invalid charge request")
    const request = parsed.data
    const amount = Number(request.amount)
    if (!Number.isSafeInteger(amount) || amount < provider.minAmount || amount > maxAmount) {
      return invalid(`amount must be an integer between ${provider.minAmount} and ${maxAmount}`)
    }

    const take = limiter.take(merchant.id)
    if (!take.ok) {
      c.header("Retry-After", String(take.retryAfterSeconds))
      return c.json(errorBody("rate_limited"), 429)
    }

    const description = request.description ?? request.resource.description
    let charge: PixCharge
    try {
      charge = await provider.createCharge({
        amount,
        expiresIn: chargeTtl,
        externalId: crypto.randomUUID(),
        metadata: { merchantId: merchant.id },
        ...(description === undefined ? {} : { description }),
      })
    } catch (error) {
      console.error("facilitator: createCharge failed", isPx402Error(error) ? error.code : error)
      return c.json(errorBody("psp_error"), 502)
    }

    const built = PixPaymentRequirementsSchema.safeParse({
      scheme: PIX_SCHEME,
      network: PIX_NETWORK,
      amount: request.amount,
      asset: PIX_ASSET,
      payTo: merchant.payTo,
      maxTimeoutSeconds: chargeTtl,
      extra: {
        paymentFlow: PIX_PAYMENT_FLOW,
        assetTransferMethod: PIX_ASSET_TRANSFER_METHOD,
        provider: provider.name,
        resourceUrl: request.resource.url,
        chargeId: charge.id,
        // brCodeBase64 stays out: it would bloat the PAYMENT-REQUIRED header; clients render brCode.
        brCode: charge.brCode,
        expiresAt: charge.expiresAt,
      },
    })
    if (!built.success || charge.amount !== amount) {
      console.error("facilitator: PSP returned an unusable charge", charge.id)
      return c.json(errorBody("psp_error"), 502)
    }

    const record: ChargeRecord = {
      id: charge.id,
      merchantId: merchant.id,
      payTo: merchant.payTo,
      amount: request.amount,
      resourceUrl: request.resource.url,
      provider: provider.name,
      brCode: charge.brCode,
      expiresAt: charge.expiresAt,
      createdAt: now(),
      paidAt: null,
      disputedAt: null,
      refundedAt: null,
      consumedAt: null,
      consumedKey: null,
    }
    if (description !== undefined) record.description = description
    if (charge.brCodeBase64 !== undefined) record.brCodeBase64 = charge.brCodeBase64
    try {
      await store.insert(record)
    } catch (error) {
      // Our own fault, not the PSP's: the PSP charge exists but we cannot track it, so nobody
      // will be asked to pay it.
      console.error("facilitator: storing charge failed", charge.id, error)
      return c.json(errorBody("unexpected_error"), 500)
    }
    return c.json({ paymentRequirements: built.data })
  })

  // No state changes here, not even paidAt.
  app.post("/verify", limit, async (c) => {
    const merchant = await authenticate(c)
    if (!merchant) return unauthorized(c)
    const json = await readJson(c)
    if (!json.ok) {
      const body: VerifyResponse = { isValid: false, invalidReason: "invalid_payload" }
      return c.json(body, 400)
    }
    const result = await runChecks(checkContext(merchant, true), json.value)
    if (result.ok) return c.json({ isValid: true } satisfies VerifyResponse)
    const body: VerifyResponse = { isValid: false, invalidReason: result.reason }
    return c.json(body, result.status)
  })

  app.post("/settle", limit, async (c) => {
    const merchant = await authenticate(c)
    if (!merchant) return unauthorized(c)
    const failure = (reason: Px402ErrorCode, transaction: string, status: 200 | 400 = 200) => {
      const body: SettlementResponse = {
        success: false,
        errorReason: reason,
        transaction,
        network: PIX_NETWORK,
      }
      return c.json(body, status)
    }
    const success = (chargeId: string, amount: string) => {
      const body: SettlementResponse = {
        success: true,
        transaction: chargeId,
        network: PIX_NETWORK,
        amount,
      }
      return c.json(body)
    }
    const key = c.req.header("idempotency-key")
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) return failure("invalid_request", "", 400)
    const json = await readJson(c)
    if (!json.ok) return failure("invalid_payload", "", 400)

    const result = await runChecks(checkContext(merchant, false), json.value)

    // A retry of the settle that consumed the charge gets the same success again. runChecks only
    // reports charge_already_consumed after the merchant and requirements matched the record.
    const isReplay = (record: ChargeRecord | undefined) =>
      key !== undefined &&
      record !== undefined &&
      record.consumedAt !== null &&
      record.consumedKey === key

    // Record what the PSP said, whatever the verdict.
    const observation = result.observation
    if (observation && "state" in observation && result.record) {
      await applyState(result.record.id, observation.state)
    }

    if (!result.ok) {
      if (result.reason === "charge_already_consumed" && result.record && isReplay(result.record)) {
        return success(result.chargeId, result.record.amount)
      }
      return failure(result.reason, result.chargeId, result.status)
    }
    if (!(await store.consume(result.chargeId, now(), key))) {
      // Lost the race (maybe to an earlier attempt with this same key), or a webhook recorded a
      // dispute or refund while we were asking the PSP.
      const current = await store.get(result.chargeId)
      if (isReplay(current)) return success(result.chargeId, result.record.amount)
      if (current?.consumedAt == null && current?.refundedAt != null) {
        return failure("charge_refunded", result.chargeId)
      }
      if (current?.consumedAt == null && current?.disputedAt != null) {
        return failure("charge_disputed", result.chargeId)
      }
      return failure("charge_already_consumed", result.chargeId)
    }
    return success(result.chargeId, result.record.amount)
  })

  app.post("/webhooks/pix", limit, async (c) => {
    if (!provider.parseWebhook) return c.notFound()
    let event: PixWebhookEvent
    try {
      event = await provider.parseWebhook(c.req.raw)
    } catch (error) {
      if (isPx402Error(error) && error.code === "invalid_webhook_secret") {
        return c.json(errorBody("invalid_webhook_secret"), 401)
      }
      return c.json(errorBody("invalid_webhook_payload"), 400)
    }
    if (!(await store.recordWebhookEvent(event.id, now()))) {
      return c.json({ ok: true, duplicate: true })
    }
    if (event.chargeId === undefined) return c.json({ ok: true, ignored: true })
    const chargeId = event.chargeId
    try {
      const record = await store.get(chargeId)
      if (!record) return c.json({ ok: true, ignored: true })
      // The event is only a hint: ask the PSP with a fresh call.
      forget(record.id)
      const state = await observe(record.id, false)
      await applyState(record.id, state)
      return c.json({ ok: true, applied: true })
    } catch (error) {
      // Unrecord the envelope so the PSP's redelivery is processed instead of dropped as a duplicate.
      console.error(
        "facilitator: webhook processing failed",
        event.id,
        isPx402Error(error) ? error.code : error,
      )
      try {
        await store.forgetWebhookEvent(event.id)
      } catch (forgetError) {
        console.error("facilitator: forgetWebhookEvent failed", event.id, forgetError)
      }
      return c.json(errorBody("webhook_retry"), 503)
    }
  })

  // Dev only, and still behind the merchant token: only the merchant that owns a charge can mark it paid.
  app.post("/dev/charges/:id/simulate-payment", async (c) => {
    if (!options.devSimulate || !provider.simulatePayment) return c.notFound()
    const merchant = await authenticate(c)
    if (!merchant) return unauthorized(c)
    const id = c.req.param("id")
    const record = await store.get(id)
    if (!record || record.merchantId !== merchant.id) return c.notFound()
    try {
      await provider.simulatePayment(id)
    } catch (error) {
      console.error("facilitator: simulatePayment failed", isPx402Error(error) ? error.code : error)
      return c.json(errorBody("psp_error"), 502)
    }
    forget(id)
    return c.json({ ok: true, chargeId: id })
  })

  if (credit && isCreditLedger(store)) {
    mountCredit(app, {
      store,
      authenticate,
      limit,
      readJson,
      checkContext,
      applyState,
      now,
      ttlSeconds: credit.ttlSeconds,
      proofWindowSeconds: credit.proofWindowSeconds,
    })
  }

  return app
}
