import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  base64UrlEncode,
  CREDIT_TTL_SECONDS,
  type CreditPaymentRequirements,
  CreditPaymentRequirementsSchema,
  CreditReverseRequestSchema,
  CreditSettleRequestSchema,
  canonicalRequestUrl,
  creditIdFor,
  decodePaymentRequired,
  decodeSettlementResponse,
  encodeJsonHeader,
  type FetchLike,
  generateCreditKey,
  isPx402Error,
  type PaymentRequired,
  type PixPaymentRequirements,
  type SettlementResponse,
  signCreditProof,
  verifyCreditProof,
} from "@p-x402/core"
import { Hono } from "hono"
import { type Px402Variables, pixPaywall } from "../src/hono"
import {
  createPaywall,
  type PaywallConfig,
  type PaywallResult,
  type PaywallRoute,
  validateRoute,
} from "../src/index"
import { FACILITATOR, fakeClock, TOKEN } from "./helpers"

const MERCHANT_ID = "loja1"
const PAY_TO = "loja-exemplo"
const ORIGIN = "https://api.example.com"
const URL_PETR4 = `${ORIGIN}/cotacao?ativo=PETR4`
const URL_VALE3 = `${ORIGIN}/cotacao?ativo=VALE3`
const route: PaywallRoute = {
  amount: 5,
  description: "Cotação de ativos",
  mimeType: "application/json",
  credit: { deposit: 2000 },
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

let warn: ReturnType<typeof spyOn>
let error: ReturnType<typeof spyOn>
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {})
  error = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  error.mockRestore()
})

// --- stub facilitator speaking section 5 ------------------------------------------------------

type Clock = ReturnType<typeof fakeClock>
type Entry = { id: string; kind: "deposit" | "debit" | "reversal"; amount: number; ref: string }
interface Recorded {
  path: string
  idempotencyKey: string | null
  body: unknown
}
type Override = (body: unknown, idemKey: string | null) => Response | Promise<Response>

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** In-process facilitator with a small credit ledger. Ledger sections run without an await. */
function creditFacilitator(clock: Clock) {
  const calls: Recorded[] = []
  const overrides: Record<string, Override | undefined> = {}
  const charges = new Map<
    string,
    { amount: string; resourceUrl: string; paid: boolean; consumedBy?: string }
  >()
  const credits = new Map<string, { entries: Entry[]; lastDepositAt: number }>()
  const nonces = new Map<string, { idemKey: string; answer: SettlementResponse | undefined }>()
  let chargeSeq = 0
  let paidByDefault = true
  const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`

  const balanceOf = (creditId: string) =>
    (credits.get(creditId)?.entries ?? []).reduce((sum, entry) => sum + entry.amount, 0)
  const infoOf = (creditId: string) => {
    const credit = credits.get(creditId)
    if (!credit) return undefined
    return {
      creditId,
      balance: String(balanceOf(creditId)),
      expiresAt: new Date(credit.lastDepositAt + CREDIT_TTL_SECONDS * 1000).toISOString(),
      // Foreign keys the server must not forward.
      tier: "gold",
    }
  }
  const refusal = (reason: string, creditId?: string): SettlementResponse => {
    const info = creditId === undefined ? undefined : infoOf(creditId)
    return {
      success: false,
      errorReason: reason,
      transaction: "",
      network: "pix:br",
      payer: "123.456.789-00",
      ...(info ? { extensions: { credit: { info }, other: { x: 1 } } } : {}),
    }
  }

  async function settle(raw: unknown, idemKey: string | null): Promise<Response> {
    if (idemKey === null || !/^[A-Za-z0-9_-]{1,128}$/.test(idemKey)) {
      return json(
        { success: false, errorReason: "invalid_request", transaction: "", network: "pix:br" },
        400,
      )
    }
    const parsed = CreditSettleRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return json(
        { success: false, errorReason: "invalid_payload", transaction: "", network: "pix:br" },
        400,
      )
    }
    const { method, paymentPayload, paymentRequirements: req } = parsed.data
    const proof = paymentPayload.payload
    if (req.payTo !== PAY_TO || paymentPayload.accepted.payTo !== req.payTo) {
      return json(refusal("pay_to_mismatch"))
    }
    const deposit = req.extra.deposit
    if (
      (proof.type === "deposit") !== (deposit !== undefined) ||
      (proof.type === "deposit" &&
        (paymentPayload.accepted.extra.deposit === undefined ||
          proof.chargeId !== deposit?.extra.chargeId))
    ) {
      return json(refusal("requirements_mismatch"))
    }
    if (Number(req.amount) > Number(proof.maxAmount)) return json(refusal("amount_mismatch"))
    if (Math.abs(clock.now() - proof.timestamp * 1000) > 60_000) {
      return json(refusal("credit_proof_expired"))
    }
    const fields = {
      method,
      url: req.extra.resourceUrl,
      payTo: req.payTo,
      maxAmount: proof.maxAmount,
      chargeId: proof.type === "deposit" ? proof.chargeId : "",
      timestamp: proof.timestamp,
      nonce: proof.nonce,
    }
    if (!(await verifyCreditProof(proof.publicKey, fields, proof.signature))) {
      return json(refusal("credit_proof_invalid"))
    }
    const creditId = await creditIdFor(MERCHANT_ID, proof.publicKey)

    // Ledger: synchronous from here on.
    const nonceKey = `${creditId}\n${proof.nonce}`
    const seen = nonces.get(nonceKey)
    if (seen !== undefined) {
      if (seen.idemKey === idemKey && seen.answer) return json(seen.answer)
      return json(refusal("credit_proof_replayed", creditId))
    }
    const answer = ((): SettlementResponse => {
      let depositInfo: { chargeId: string; amount: string } | undefined
      if (proof.type === "deposit" && deposit !== undefined) {
        const charge = charges.get(proof.chargeId)
        if (
          !charge ||
          charge.amount !== deposit.amount ||
          charge.resourceUrl !== deposit.extra.resourceUrl
        ) {
          return refusal("charge_not_found", creditId)
        }
        if (!charge.paid) return refusal("settlement_pending", creditId)
        if (charge.consumedBy !== undefined && charge.consumedBy !== creditId) {
          return refusal("charge_already_consumed", creditId)
        }
        if (charge.consumedBy === undefined) {
          charge.consumedBy = creditId
          const credit = credits.get(creditId) ?? { entries: [], lastDepositAt: 0 }
          credits.set(creditId, credit)
          credit.entries.push({
            id: id("dep"),
            kind: "deposit",
            amount: Number(charge.amount),
            ref: proof.chargeId,
          })
          credit.lastDepositAt = clock.now()
        }
        depositInfo = { chargeId: proof.chargeId, amount: charge.amount }
      }
      const credit = credits.get(creditId)
      if (!credit) return refusal("credit_not_found")
      const price = Number(req.amount)
      if (balanceOf(creditId) < price) return refusal("credit_insufficient", creditId)
      const debit: Entry = { id: id("dbt"), kind: "debit", amount: -price, ref: proof.nonce }
      credit.entries.push(debit)
      const info = infoOf(creditId)
      return {
        success: true,
        payer: "123.456.789-00",
        transaction: debit.id,
        network: "pix:br",
        amount: req.amount,
        extensions: {
          credit: { info: { ...info, ...(depositInfo ? { deposit: depositInfo } : {}) } },
          other: { x: 1 },
        },
      }
    })()
    nonces.set(nonceKey, { idemKey, answer })
    return json(answer)
  }

  async function reverse(raw: unknown): Promise<Response> {
    const parsed = CreditReverseRequestSchema.safeParse(raw)
    if (!parsed.success) return json({ error: "invalid_payload" }, 400)
    const { publicKey, nonce } = parsed.data
    const creditId = await creditIdFor(MERCHANT_ID, publicKey)
    const entries = credits.get(creditId)?.entries ?? []
    const done = entries.find((entry) => entry.kind === "reversal" && entry.ref === nonce)
    if (done)
      return json({ reversed: true, transaction: done.id, balance: `${balanceOf(creditId)}` })
    const debit = entries.find((entry) => entry.kind === "debit" && entry.ref === nonce)
    if (debit) {
      const entry: Entry = { id: id("rev"), kind: "reversal", amount: -debit.amount, ref: nonce }
      entries.push(entry)
      return json({ reversed: true, transaction: entry.id, balance: `${balanceOf(creditId)}` })
    }
    const key = `${creditId}\n${nonce}`
    if (!nonces.has(key)) nonces.set(key, { idemKey: "", answer: undefined })
    return json({ reversed: false })
  }

  const fetch: FetchLike = async (request) => {
    const path = new URL(request.url).pathname
    const body: unknown = await request.json()
    const idemKey = request.headers.get("idempotency-key")
    calls.push({ path, idempotencyKey: idemKey, body })
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
      return json({ error: "unauthorized" }, 401)
    }
    const override = overrides[path]
    if (override) return override(body, idemKey)
    return handleDefault(path, body, idemKey)
  }

  function handleDefault(path: string, body: unknown, idemKey: string | null) {
    if (path === "/pix/charges") {
      chargeSeq += 1
      const req = body as { amount: string; resource: { url: string } }
      const chargeId = `pix_char_mock_${String(chargeSeq).padStart(4, "0")}`
      charges.set(chargeId, {
        amount: req.amount,
        resourceUrl: req.resource.url,
        paid: paidByDefault,
      })
      const requirements: PixPaymentRequirements = {
        scheme: "exact",
        network: "pix:br",
        amount: req.amount,
        asset: "BRL",
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: {
          paymentFlow: "upfront",
          assetTransferMethod: "pix-charge",
          provider: "mock",
          resourceUrl: req.resource.url,
          chargeId,
          brCode: "00020101021226",
          expiresAt: "2026-11-25T15:05:00.000Z",
        },
      }
      return json({ paymentRequirements: requirements })
    }
    if (path === "/credit/settle") return settle(body, idemKey)
    if (path === "/credit/reverse") return reverse(body)
    if (path === "/verify") return json({ isValid: true })
    return json({ error: "not_found" }, 404)
  }

  return {
    fetch,
    calls,
    handleDefault,
    callsTo: (path: string) => calls.filter((call) => call.path === path),
    reply(path: string, override: Override | undefined) {
      overrides[path] = override
    },
    setPaid(chargeId: string) {
      const charge = charges.get(chargeId)
      if (charge) charge.paid = true
    },
    set paidByDefault(value: boolean) {
      paidByDefault = value
    },
    balance: async (publicKey: string) => balanceOf(await creditIdFor(MERCHANT_ID, publicKey)),
    entries: async (publicKey: string) => [
      ...(credits.get(await creditIdFor(MERCHANT_ID, publicKey))?.entries ?? []),
    ],
  }
}

// --- client side ------------------------------------------------------------------------------

type Key = Awaited<ReturnType<typeof generateCreditKey>>

function randomNonce(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)))
}

function creditOfferOf(required: PaymentRequired): CreditPaymentRequirements {
  const entry = required.accepts.find((accept) => accept.scheme === "credit")
  return CreditPaymentRequirementsSchema.parse(entry)
}

interface SignOptions {
  url?: string
  method?: string
  type?: "deposit" | "voucher"
  maxAmount?: string
  timestamp?: number
  nonce?: string
  accepted?: unknown
  payload?: Record<string, unknown>
}

async function signedRequest(
  key: Key,
  offer: CreditPaymentRequirements,
  clock: Clock,
  options: SignOptions = {},
): Promise<{ request: Request; header: string; nonce: string }> {
  const url = options.url ?? URL_PETR4
  const method = options.method ?? "GET"
  const type = options.type ?? (offer.extra.deposit ? "deposit" : "voucher")
  const chargeId = type === "deposit" ? (offer.extra.deposit?.extra.chargeId ?? "") : ""
  const maxAmount = options.maxAmount ?? "100"
  const timestamp = options.timestamp ?? Math.floor(clock.now() / 1000)
  const nonce = options.nonce ?? randomNonce()
  const signature = await signCreditProof(key.keyPair.privateKey, {
    method,
    url: canonicalRequestUrl(url),
    payTo: offer.payTo,
    maxAmount,
    chargeId,
    timestamp,
    nonce,
  })
  const { deposit: _deposit, ...voucherExtra } = offer.extra
  const accepted =
    options.accepted ??
    (type === "deposit"
      ? offer
      : { ...offer, extra: { ...voucherExtra, resourceUrl: canonicalRequestUrl(url) } })
  const payload = options.payload ?? {
    type,
    publicKey: key.publicKey,
    ...(type === "deposit" ? { chargeId } : {}),
    maxAmount,
    timestamp,
    nonce,
    signature,
  }
  const header = encodeJsonHeader({ x402Version: 2, accepted, payload })
  return {
    request: new Request(url, { method, headers: { "PAYMENT-SIGNATURE": header } }),
    header,
    nonce,
  }
}

// --- harness ----------------------------------------------------------------------------------

function setup(extra: Partial<PaywallConfig> = {}) {
  const clock = fakeClock()
  const stub = creditFacilitator(clock)
  const paywall = createPaywall({
    facilitatorUrl: FACILITATOR,
    token: TOKEN,
    fetch: stub.fetch,
    now: clock.now,
    ipRateLimit: { limit: 1000, windowMs: 60_000 },
    ...extra,
  })
  return { clock, stub, paywall }
}

type Setup = ReturnType<typeof setup>

function response(result: PaywallResult): Response {
  if (result.type !== "response") throw new Error(`expected a response, got ${result.type}`)
  return result.response
}

function credited(result: PaywallResult) {
  if (result.type !== "credit") throw new Error(`expected credit, got ${result.type}`)
  return result
}

async function offerFor(env: Setup, r: PaywallRoute = route, url = URL_PETR4) {
  const res = response(await env.paywall.handle(new Request(url), r, { clientIp: "1.2.3.4" }))
  expect(res.status).toBe(402)
  return creditOfferOf(decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED") ?? ""))
}

/** First call: offer, deposit, debit, 200. Returns the key and the cached voucher offer. */
async function deposited(env: Setup, r: PaywallRoute = route, maxAmount = "100") {
  const key = await generateCreditKey()
  const offer = await offerFor(env, r)
  const { request } = await signedRequest(key, offer, env.clock, { maxAmount })
  const result = credited(await env.paywall.handle(request, r, { clientIp: "1.2.3.4" }))
  const out = await result.finalize(new Response("ok"))
  expect(out.status).toBe(200)
  return { key, offer, result }
}

async function settledReverses(stub: ReturnType<typeof creditFacilitator>, count: number) {
  for (let i = 0; i < 50 && stub.callsTo("/credit/reverse").length < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  // Let the last reverse answer land.
  await new Promise((resolve) => setTimeout(resolve, 5))
}

function sentSettle(stub: ReturnType<typeof creditFacilitator>, index: number) {
  const call = stub.callsTo("/credit/settle")[index]
  if (!call) throw new Error(`no /credit/settle call ${index}`)
  return call.body as {
    paymentRequirements: CreditPaymentRequirements
    paymentPayload: { payload: { nonce: string } }
  }
}

function failureOf(res: Response): SettlementResponse {
  return decodeSettlementResponse(res.headers.get("PAYMENT-RESPONSE") ?? "")
}

// --- route validation -------------------------------------------------------------------------

describe("credit route validation", () => {
  test("bad credit options throw invalid_request without a facilitator call", async () => {
    const env = setup()
    const bad: PaywallRoute[] = [
      { amount: 5, credit: { deposit: 0 } },
      { amount: 5, credit: { deposit: "abc" } },
      { amount: 5, credit: { deposit: 1.5 } },
      { amount: 5, credit: { deposit: 4 } },
      { amount: 5, resource: URL_PETR4, credit: { deposit: 2000 } },
      { amount: 5, credit: { deposit: 2000, perCall: "yes" as unknown as boolean } },
      { amount: 5, credit: { deposit: 2000, description: "x".repeat(141) } },
      { amount: 5, credit: null as unknown as { deposit: number } },
    ]
    for (const r of bad) {
      expect(() => validateRoute(r)).toThrow()
      const err = await env.paywall.handle(new Request(URL_PETR4), r).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(isPx402Error(err) && err.code).toBe("invalid_request")
    }
    expect(validateRoute({ amount: 5, credit: { deposit: 5, perCall: true } })).toBe("5")
    expect(env.stub.calls).toHaveLength(0)
  })

  test("HEAD and OPTIONS never create a deposit charge", async () => {
    const env = setup()
    for (const method of ["HEAD", "OPTIONS"]) {
      const res = response(await env.paywall.handle(new Request(URL_PETR4, { method }), route))
      expect(res.status).toBe(402)
    }
    expect(env.stub.calls).toHaveLength(0)
  })
})

// --- the 402 offer ----------------------------------------------------------------------------

describe("credit offer", () => {
  test("credit only by default: contract key order, deposit bound to the origin root", async () => {
    const env = setup()
    const res = response(
      await env.paywall.handle(new Request(`${URL_PETR4}#frag`), route, { clientIp: "1.2.3.4" }),
    )
    expect(res.status).toBe(402)
    const body = (await res.json()) as PaymentRequired
    expect(decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED") ?? "")).toEqual(body)
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull()
    expect(Object.keys(body)).toEqual(["x402Version", "error", "resource", "accepts"])
    expect(body.error).toBe("payment_required")
    expect(body.resource).toEqual({
      url: URL_PETR4,
      description: "Cotação de ativos",
      mimeType: "application/json",
    })
    expect(body.accepts).toHaveLength(1)
    const entry = body.accepts[0] as CreditPaymentRequirements
    expect(Object.keys(entry)).toEqual([
      "scheme",
      "network",
      "amount",
      "asset",
      "payTo",
      "maxTimeoutSeconds",
      "extra",
    ])
    expect(Object.keys(entry.extra)).toEqual(["paymentFlow", "resourceUrl", "deposit"])
    expect(entry).toMatchObject({
      scheme: "credit",
      network: "pix:br",
      amount: "5",
      asset: "BRL",
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { paymentFlow: "upfront", resourceUrl: URL_PETR4 },
    })
    expect(entry.extra.deposit?.amount).toBe("2000")
    expect(entry.extra.deposit?.extra.resourceUrl).toBe(`${ORIGIN}/`)
    expect(env.stub.calls).toEqual([
      {
        path: "/pix/charges",
        idempotencyKey: null,
        body: { resource: { url: `${ORIGIN}/` }, amount: "2000", description: "Crédito pré-pago" },
      },
    ])
  })

  test("perCall: the exact entry comes first, as createCharge builds it; the IP cap is taken once", async () => {
    const env = setup({ ipRateLimit: { limit: 1, windowMs: 60_000 } })
    const r: PaywallRoute = {
      ...route,
      credit: { deposit: 2000, perCall: true, description: "Recarga" },
    }
    const res = response(
      await env.paywall.handle(new Request(URL_PETR4), r, { clientIp: "1.2.3.4" }),
    )
    expect(res.status).toBe(402)
    const body = (await res.json()) as PaymentRequired
    expect(body.accepts.map((accept) => accept.scheme)).toEqual(["exact", "credit"])
    expect(body.accepts[0]?.amount).toBe("5")
    expect((body.accepts[0] as PixPaymentRequirements).extra.resourceUrl).toBe(URL_PETR4)
    expect(env.stub.calls.map((call) => call.body)).toEqual([
      {
        resource: {
          url: URL_PETR4,
          description: "Cotação de ativos",
          mimeType: "application/json",
        },
        amount: "5",
        description: "Cotação de ativos",
      },
      { resource: { url: `${ORIGIN}/` }, amount: "2000", description: "Recarga" },
    ])
    // Two charges, one hit: a limit of 1 still allowed this 402 and refuses the next.
    const capped = response(
      await env.paywall.handle(new Request(URL_PETR4), r, { clientIp: "1.2.3.4" }),
    )
    expect(capped.status).toBe(429)
    expect(env.stub.calls).toHaveLength(2)
  })

  test("publicOrigin builds both the resource URL and the deposit root", async () => {
    const env = setup({ publicOrigin: "https://pub.example.com" })
    const offer = await offerFor(env, route, "http://10.0.0.5:8080/cotacao?ativo=PETR4")
    expect(offer.extra.resourceUrl).toBe("https://pub.example.com/cotacao?ativo=PETR4")
    expect(offer.extra.deposit?.extra.resourceUrl).toBe("https://pub.example.com/")
  })

  test("a deposit charge for another amount or resource is a 502, not an offer", async () => {
    for (const tamper of [{ amount: "1999" }, { resourceUrl: URL_PETR4 }]) {
      const env = setup()
      env.stub.reply("/pix/charges", async (body, key) => {
        const res = await env.stub.handleDefault("/pix/charges", body, key)
        const data = (await res.json()) as { paymentRequirements: PixPaymentRequirements }
        const req = data.paymentRequirements
        return json({
          paymentRequirements: {
            ...req,
            amount: tamper.amount ?? req.amount,
            extra: { ...req.extra, resourceUrl: tamper.resourceUrl ?? req.extra.resourceUrl },
          },
        })
      })
      const res = response(await env.paywall.handle(new Request(URL_PETR4), route))
      expect(res.status).toBe(502)
      expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull()
    }
  })
})

// --- paying with credit -----------------------------------------------------------------------

describe("credit payment", () => {
  test("deposit: one /credit/settle with the rebuilt requirements, then a whitelisted receipt", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { request, header } = await signedRequest(key, offer, env.clock)
    const result = credited(await env.paywall.handle(request, route, { clientIp: "1.2.3.4" }))

    const [call, ...rest] = env.stub.callsTo("/credit/settle")
    expect(rest).toHaveLength(0)
    expect(call?.idempotencyKey).toMatch(UUID_RE)
    const sent = call?.body as Record<string, unknown>
    expect(Object.keys(sent)).toEqual([
      "x402Version",
      "method",
      "paymentPayload",
      "paymentRequirements",
    ])
    expect(sent.method).toBe("GET")
    // The client's payload, unchanged.
    expect(encodeJsonHeader(sent.paymentPayload)).toBe(header)
    const requirements = sent.paymentRequirements as CreditPaymentRequirements
    expect(requirements).toEqual(offer)
    expect(Object.keys(requirements.extra.deposit ?? {})).toEqual([
      "scheme",
      "network",
      "asset",
      "amount",
      "payTo",
      "maxTimeoutSeconds",
      "extra",
    ])

    const creditId = await creditIdFor(MERCHANT_ID, key.publicKey)
    expect(result.amount).toBe("5")
    expect(result.transaction).toMatch(/^dbt_[0-9a-f]{32}$/)
    expect(result.credit).toEqual({
      creditId,
      balance: "1995",
      expiresAt: "2026-12-25T15:00:00.000Z",
      deposit: { chargeId: "pix_char_mock_0001", amount: "2000" },
    })
    const out = await result.finalize(
      new Response('{"ok":true}', { status: 201, headers: { "x-handler": "1" } }),
    )
    expect(out.status).toBe(201)
    expect(out.headers.get("x-handler")).toBe("1")
    expect(await out.text()).toBe('{"ok":true}')
    expect(JSON.parse(atob(out.headers.get("PAYMENT-RESPONSE") ?? ""))).toEqual({
      success: true,
      transaction: result.transaction,
      network: "pix:br",
      amount: "5",
      extensions: { credit: { info: result.credit } },
    })
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(0)
  })

  test("voucher: no deposit in the requirements, even when accepted carries one", async () => {
    const env = setup()
    const { key, offer } = await deposited(env)
    const { request } = await signedRequest(key, offer, env.clock, {
      url: URL_VALE3,
      type: "voucher",
      accepted: { ...offer, extra: { ...offer.extra, resourceUrl: URL_VALE3 } },
    })
    const result = credited(await env.paywall.handle(request, route))
    expect(result.credit.balance).toBe("1990")
    expect(result.credit.deposit).toBeUndefined()
    const requirements = sentSettle(env.stub, 1).paymentRequirements
    expect(requirements.extra).toEqual({ paymentFlow: "upfront", resourceUrl: URL_VALE3 })
  })

  test("price cap: the route price is sent, not the client's; above maxAmount it is refused", async () => {
    const env = setup()
    const { key, offer } = await deposited(env)
    const { request } = await signedRequest(key, offer, env.clock, {
      type: "voucher",
      maxAmount: "4",
      accepted: {
        ...offer,
        amount: "1",
        extra: { paymentFlow: "upfront", resourceUrl: URL_PETR4 },
      },
    })
    const res = response(await env.paywall.handle(request, route))
    const sent = env.stub.callsTo("/credit/settle")[1]?.body as {
      paymentRequirements: { amount: string }
    }
    expect(sent.paymentRequirements.amount).toBe("5")
    expect(res.status).toBe(402)
    expect(await res.json()).toEqual({ error: "amount_mismatch" })
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull()
    expect(failureOf(res)).toEqual({
      success: false,
      errorReason: "amount_mismatch",
      transaction: "",
      network: "pix:br",
    })
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(0)
  })

  test("a malformed credit payload is 400 invalid_payload with no facilitator call", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const good = JSON.parse(atob((await signedRequest(key, offer, env.clock)).header)) as {
      payload: Record<string, unknown>
      accepted: CreditPaymentRequirements
    }
    const { deposit: _deposit, ...noDeposit } = offer.extra
    const variants: SignOptions[] = [
      { payload: { ...good.payload, publicKey: String(good.payload.publicKey).slice(1) } },
      { payload: { ...good.payload, signature: String(good.payload.signature).slice(1) } },
      { payload: { ...good.payload, nonce: "a".repeat(21) } },
      { payload: { ...good.payload, extra: "x" } },
      { payload: { ...good.payload, type: "refund" } },
      { payload: { ...good.payload, timestamp: 1.5 } },
      { accepted: { ...offer, extra: noDeposit } },
      { accepted: { ...offer, payTo: "a\nb" } },
    ]
    for (const variant of variants) {
      const { request } = await signedRequest(key, offer, env.clock, variant)
      const res = response(await env.paywall.handle(request, route))
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: "invalid_payload" })
    }
    expect(env.stub.callsTo("/credit/settle")).toHaveLength(0)
  })

  test("off the credit route a credit payload is invalid; on it an exact payload pays per call", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { request } = await signedRequest(key, offer, env.clock)
    const plain = response(await env.paywall.handle(request, { amount: 5 }))
    expect(plain.status).toBe(400)
    expect(await plain.json()).toEqual({ error: "invalid_payload" })

    const exact = offer.extra.deposit as PixPaymentRequirements
    const header = encodeJsonHeader({
      x402Version: 2,
      accepted: { ...exact, amount: "5", extra: { ...exact.extra, resourceUrl: URL_PETR4 } },
      payload: { chargeId: exact.extra.chargeId },
    })
    const result = await env.paywall.handle(
      new Request(URL_PETR4, { headers: { "PAYMENT-SIGNATURE": header } }),
      route,
    )
    expect(result.type).toBe("paid")
    expect(env.stub.callsTo("/verify")).toHaveLength(1)
    expect(env.stub.callsTo("/credit/settle")).toHaveLength(0)
  })

  test("transport errors and 5xx are retried twice with the same Idempotency-Key", async () => {
    const env = setup()
    let failures = 2
    env.stub.reply("/credit/settle", (body, key) => {
      if (failures-- > 0) return json({ error: "boom" }, 503)
      return env.stub.handleDefault("/credit/settle", body, key)
    })
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { request } = await signedRequest(key, offer, env.clock)
    credited(await env.paywall.handle(request, route))
    const keys = env.stub.callsTo("/credit/settle").map((call) => call.idempotencyKey)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
  })

  test("I5: an unknown or broken settle answer reverses and answers 502; nothing is paid", async () => {
    const broken: [string, (env: Setup) => Override][] = [
      ["5xx after retries", () => () => json({ error: "down" }, 500)],
      ["timeout", () => () => new Promise<Response>(() => {})],
      ["not JSON", () => () => new Response("<html>", { status: 200 })],
      ["404, credit off", () => () => json({ error: "not_found" }, 404)],
      ["429", () => () => json({ error: "rate_limited" }, 429)],
      [
        "success without info",
        () => () => json({ success: true, transaction: "dbt_x", network: "pix:br", amount: "5" }),
      ],
      [
        "failure without reason",
        () => () => json({ success: false, transaction: "", network: "pix:br" }),
      ],
    ]
    const mutated: [string, (s: SettlementResponse) => SettlementResponse, number][] = [
      ["success for another amount", (s) => ({ ...s, amount: "4" }), 200],
      ["success with no transaction", (s) => ({ ...s, transaction: "" }), 200],
      ["success on a 400", (s) => s, 400],
    ]
    for (const [name, make] of broken) {
      const env = setup({ facilitatorTimeoutMs: 10 })
      const { key, offer } = await deposited(env)
      env.stub.reply("/credit/settle", make(env))
      const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
      const res = response(await env.paywall.handle(request, route))
      expect([name, res.status]).toEqual([name, 502])
      expect(await res.json()).toEqual({ error: "facilitator_error" })
      expect(failureOf(res)).toEqual({
        success: false,
        errorReason: "facilitator_error",
        transaction: "",
        network: "pix:br",
      })
      expect([name, env.stub.callsTo("/credit/reverse").length]).toEqual([name, 1])
      expect(await env.stub.balance(key.publicKey)).toBe(1995)
    }
    for (const [name, mutate, status] of mutated) {
      const env = setup()
      const { key, offer } = await deposited(env)
      env.stub.reply("/credit/settle", async (body, idem) => {
        const res = await env.stub.handleDefault("/credit/settle", body, idem)
        return json(mutate((await res.json()) as SettlementResponse), status)
      })
      const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
      const res = response(await env.paywall.handle(request, route))
      expect([name, res.status]).toEqual([name, 502])
      // The debit had committed: the reversal gives it back.
      expect([name, await env.stub.balance(key.publicKey)]).toEqual([name, 1995])
      expect((await env.stub.entries(key.publicKey)).map((entry) => entry.kind)).toEqual([
        "deposit",
        "debit",
        "debit",
        "reversal",
      ])
    }
  })

  test("401 is the merchant's config error: 500 unauthorized", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    env.stub.reply("/credit/settle", () => json({ error: "unauthorized" }, 401))
    const { request } = await signedRequest(key, offer, env.clock)
    const res = response(await env.paywall.handle(request, route))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "unauthorized" })
    expect(env.stub.callsTo("/credit/settle")).toHaveLength(1)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(0)
  })

  test("settlement_pending: 402 with the rebuilt offer and Retry-After; a fresh proof pays later", async () => {
    const env = setup({ settlementPendingRetryAfterSeconds: 1 })
    env.stub.paidByDefault = false
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const first = await signedRequest(key, offer, env.clock)
    const res = response(await env.paywall.handle(first.request, route))
    expect(res.status).toBe(402)
    expect(res.headers.get("retry-after")).toBe("1")
    const body = (await res.json()) as PaymentRequired
    expect(Object.keys(body)).toEqual(["x402Version", "resource", "accepts", "error"])
    expect(body.error).toBe("settlement_pending")
    expect(body.accepts).toEqual([offer])
    expect(decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED") ?? "")).toEqual(body)
    expect(failureOf(res)).toMatchObject({ success: false, errorReason: "settlement_pending" })
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(0)

    env.stub.setPaid("pix_char_mock_0001")
    // The pending proof's nonce was burned.
    const replay = response(await env.paywall.handle(first.request.clone(), route))
    expect(await replay.json()).toEqual({ error: "credit_proof_replayed" })
    const fresh = await signedRequest(key, offer, env.clock)
    expect(credited(await env.paywall.handle(fresh.request, route)).credit.balance).toBe("1995")
  })

  test("settlement_pending on a 400 is mapped the same way", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    env.stub.reply("/credit/settle", () =>
      json(
        { success: false, errorReason: "settlement_pending", transaction: "", network: "pix:br" },
        400,
      ),
    )
    const { request } = await signedRequest(key, offer, env.clock)
    const res = response(await env.paywall.handle(request, route))
    expect(res.status).toBe(402)
    expect(res.headers.get("retry-after")).toBe("2")
    expect(((await res.json()) as PaymentRequired).error).toBe("settlement_pending")
  })

  test("credit_not_found: a new deposit offer, no credit info", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { deposit: _deposit, ...voucherExtra } = offer.extra
    const voucherOffer = { ...offer, extra: voucherExtra }
    const { request } = await signedRequest(key, voucherOffer, env.clock)
    const res = response(await env.paywall.handle(request, route))
    expect(res.status).toBe(402)
    const body = (await res.json()) as PaymentRequired
    expect(body.error).toBe("credit_not_found")
    expect(creditOfferOf(body).extra.deposit?.extra.chargeId).toBe("pix_char_mock_0002")
    expect(failureOf(res)).toEqual({
      success: false,
      errorReason: "credit_not_found",
      transaction: "",
      network: "pix:br",
    })
  })

  test("credit_insufficient: a top-up offer (plus exact with perCall) and only the credit info", async () => {
    const env = setup()
    const r: PaywallRoute = { amount: 2000, credit: { deposit: 2000, perCall: true } }
    const { key, offer } = await deposited(env, r, "2000")
    const { request } = await signedRequest(key, offer, env.clock, {
      type: "voucher",
      maxAmount: "2000",
    })
    const res = response(await env.paywall.handle(request, r, { clientIp: "1.2.3.4" }))
    expect(res.status).toBe(402)
    const body = (await res.json()) as PaymentRequired
    expect(body.error).toBe("credit_insufficient")
    expect(body.accepts.map((accept) => accept.scheme)).toEqual(["exact", "credit"])
    expect(decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED") ?? "")).toEqual(body)
    const creditId = await creditIdFor(MERCHANT_ID, key.publicKey)
    // No payer, no foreign extension, no foreign info key.
    expect(JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE") ?? ""))).toEqual({
      success: false,
      errorReason: "credit_insufficient",
      transaction: "",
      network: "pix:br",
      extensions: {
        credit: { info: { creditId, balance: "0", expiresAt: "2026-12-25T15:00:00.000Z" } },
      },
    })
  })

  test("a top-up offer takes the IP cap too", async () => {
    const env = setup({ ipRateLimit: { limit: 1, windowMs: 60_000 } })
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
    const res = response(await env.paywall.handle(request, route, { clientIp: "1.2.3.4" }))
    expect(res.status).toBe(429)
  })

  test("credit_expired is offered a deposit as well", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    env.stub.reply("/credit/settle", () =>
      json({ success: false, errorReason: "credit_expired", transaction: "", network: "pix:br" }),
    )
    const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
    const res = response(await env.paywall.handle(request, route))
    expect(res.status).toBe(402)
    expect(((await res.json()) as PaymentRequired).error).toBe("credit_expired")
    expect(res.headers.get("PAYMENT-REQUIRED")).not.toBeNull()
  })

  test("every other refusal is 402 {error} with no offer and no reversal", async () => {
    const reasons = [
      "credit_frozen",
      "credit_proof_invalid",
      "credit_proof_expired",
      "credit_proof_replayed",
      "amount_mismatch",
      "pay_to_mismatch",
      "requirements_mismatch",
      "charge_already_consumed",
      "charge_expired",
      "invalid_payload",
      "invalid_x402_version",
    ]
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    for (const reason of reasons) {
      env.stub.reply("/credit/settle", () =>
        json({ success: false, errorReason: reason, transaction: "", network: "pix:br" }),
      )
      const { request } = await signedRequest(key, offer, env.clock)
      const res = response(await env.paywall.handle(request, route))
      expect([reason, res.status]).toEqual([reason, 402])
      expect(await res.json()).toEqual({ error: reason })
      expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull()
      expect(failureOf(res).errorReason).toBe(reason)
    }
    expect(env.stub.callsTo("/pix/charges")).toHaveLength(1)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(0)
  })

  test("real refusals from the ledger: tampered method, stale timestamp, replayed proof", async () => {
    const env = setup()
    const { key, offer } = await deposited(env)
    const post = await signedRequest(key, offer, env.clock, { type: "voucher" })
    const asPost = new Request(URL_PETR4, { method: "POST", headers: post.request.headers })
    expect(await response(await env.paywall.handle(asPost, route)).json()).toEqual({
      error: "credit_proof_invalid",
    })
    const stale = await signedRequest(key, offer, env.clock, {
      type: "voucher",
      timestamp: Math.floor(env.clock.now() / 1000) - 61,
    })
    expect(await response(await env.paywall.handle(stale.request, route)).json()).toEqual({
      error: "credit_proof_expired",
    })
    const once = await signedRequest(key, offer, env.clock, { type: "voucher" })
    credited(await env.paywall.handle(once.request.clone(), route))
    expect(await response(await env.paywall.handle(once.request, route)).json()).toEqual({
      error: "credit_proof_replayed",
    })
    expect(await env.stub.balance(key.publicKey)).toBe(1990)
  })

  test("100 concurrent vouchers on 2000 at price 50: exactly 40 debits, 60 top-up offers", async () => {
    const env = setup()
    const r: PaywallRoute = { amount: 50, credit: { deposit: 2000 } }
    const key = await generateCreditKey()
    const offer = await offerFor(env, r)
    // The deposit alone: an exact debit of 50 that is then reversed leaves 2000.
    const first = credited(
      await env.paywall.handle((await signedRequest(key, offer, env.clock)).request, r),
    )
    await first.finalize(new Response("fail", { status: 500 }))
    expect(await env.stub.balance(key.publicKey)).toBe(2000)
    const requests = await Promise.all(
      Array.from({ length: 100 }, () => signedRequest(key, offer, env.clock, { type: "voucher" })),
    )
    const results = await Promise.all(requests.map(({ request }) => env.paywall.handle(request, r)))
    const ok = results.filter((result) => result.type === "credit")
    const refused = results.filter(
      (result) => result.type === "response" && result.response.status === 402,
    )
    expect(ok).toHaveLength(40)
    expect(refused).toHaveLength(60)
    for (const result of refused) {
      const body = (await response(result).json()) as PaymentRequired
      expect(body.error).toBe("credit_insufficient")
    }
    expect(await env.stub.balance(key.publicKey)).toBe(0)
  })
})

// --- after the handler ------------------------------------------------------------------------

describe("finalize and release", () => {
  async function voucherResult(env: Setup) {
    const { key, offer } = await deposited(env)
    const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
    const result = credited(await env.paywall.handle(request, route))
    expect(await env.stub.balance(key.publicKey)).toBe(1990)
    return { key, result }
  }

  test("I6: a 4xx or 5xx handler answer passes unchanged and the debit is reversed once", async () => {
    for (const status of [500, 404, 400]) {
      const env = setup()
      const { key, result } = await voucherResult(env)
      const handlerResponse = new Response("nope", { status })
      const out = await result.finalize(handlerResponse)
      expect(out).toBe(handlerResponse)
      expect(out.headers.get("PAYMENT-RESPONSE")).toBeNull()
      expect(env.stub.callsTo("/credit/reverse")).toHaveLength(1)
      expect(env.stub.callsTo("/credit/reverse")[0]?.body).toEqual({
        x402Version: 2,
        publicKey: key.publicKey,
        nonce: sentSettle(env.stub, 1).paymentPayload.payload.nonce,
        timestamp: Math.floor(env.clock.now() / 1000),
        transaction: result.transaction,
      })
      // Bound to the settle attempt that made the debit.
      expect(env.stub.callsTo("/credit/reverse")[0]?.idempotencyKey).toBe(
        env.stub.callsTo("/credit/settle")[1]?.idempotencyKey ?? "missing",
      )
      expect(await env.stub.balance(key.publicKey)).toBe(1995)
    }
  })

  test("a 3xx is never delivered: 500 unexpected_error and the debit is reversed", async () => {
    const env = setup()
    const { key, result } = await voucherResult(env)
    const out = await result.finalize(
      new Response(null, { status: 302, headers: { location: "/free" } }),
    )
    expect(out.status).toBe(500)
    expect(out.headers.get("location")).toBeNull()
    expect(await out.json()).toEqual({ error: "unexpected_error" })
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
  })

  test("release reverses in the background; finalize and release together reverse once", async () => {
    const env = setup()
    const { key, result } = await voucherResult(env)
    result.release()
    result.release()
    await settledReverses(env.stub, 1)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(1)
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
    // Already reversed: a late 2xx must not hand the resource out.
    const late = await result.finalize(new Response("data"))
    expect(late.status).toBe(500)
    expect(late.headers.get("PAYMENT-RESPONSE")).toBeNull()

    const env2 = setup()
    const second = await voucherResult(env2)
    const out = await second.result.finalize(new Response("err", { status: 500 }))
    second.result.release()
    expect(out.status).toBe(500)
    await settledReverses(env2.stub, 1)
    expect(env2.stub.callsTo("/credit/reverse")).toHaveLength(1)
    expect(await env2.stub.balance(second.key.publicKey)).toBe(1995)
  })

  test("a deposit request whose handler fails keeps the deposit and reverses the debit", async () => {
    const env = setup()
    const key = await generateCreditKey()
    const offer = await offerFor(env)
    const { request } = await signedRequest(key, offer, env.clock)
    const result = credited(await env.paywall.handle(request, route))
    await result.finalize(new Response("boom", { status: 503 }))
    expect(await env.stub.balance(key.publicKey)).toBe(2000)
    expect((await env.stub.entries(key.publicKey)).map((entry) => entry.kind)).toEqual([
      "deposit",
      "debit",
      "reversal",
    ])
  })

  test("settle commits but every answer is lost: reverse restores the balance", async () => {
    const env = setup({ facilitatorTimeoutMs: 10 })
    const { key, offer } = await deposited(env)
    env.stub.reply("/credit/settle", async (body, idem) => {
      await env.stub.handleDefault("/credit/settle", body, idem)
      return new Promise<Response>(() => {})
    })
    const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
    const res = response(await env.paywall.handle(request, route))
    expect(res.status).toBe(502)
    expect(env.stub.callsTo("/credit/settle")).toHaveLength(4)
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
    expect((await env.stub.entries(key.publicKey)).filter((e) => e.kind === "debit")).toHaveLength(
      2,
    )
  })

  test("reverse before a late settle: the late settle is refused as replayed, no entry", async () => {
    const env = setup({ facilitatorTimeoutMs: 10 })
    const { key, offer } = await deposited(env)
    const held: { body: unknown; idem: string | null }[] = []
    env.stub.reply("/credit/settle", (body, idem) => {
      held.push({ body, idem })
      return new Promise<Response>(() => {})
    })
    const { request } = await signedRequest(key, offer, env.clock, { type: "voucher" })
    expect(response(await env.paywall.handle(request, route)).status).toBe(502)
    const reversed = env.stub.callsTo("/credit/reverse")
    expect(reversed).toHaveLength(1)
    const late = held[0]
    if (!late) throw new Error("no held settle")
    const answer = (await (
      await env.stub.handleDefault("/credit/settle", late.body, late.idem)
    ).json()) as SettlementResponse
    expect(answer.errorReason).toBe("credit_proof_replayed")
    expect(await env.stub.entries(key.publicKey)).toHaveLength(2)
    expect(await env.stub.balance(key.publicKey)).toBe(1995)
  })

  test("a failed reversal is logged and never throws into the response", async () => {
    const env = setup()
    const { result } = await voucherResult(env)
    env.stub.reply("/credit/reverse", () => json({ error: "down" }, 503))
    const handlerResponse = new Response("nope", { status: 500 })
    expect(await result.finalize(handlerResponse)).toBe(handlerResponse)
    expect(env.stub.callsTo("/credit/reverse")).toHaveLength(3)
    expect(error).toHaveBeenCalled()
  })
})

// --- Hono -------------------------------------------------------------------------------------

describe("pixPaywall with credit (Hono)", () => {
  function app(env: Setup | undefined = undefined, extra: Partial<PaywallConfig> = {}) {
    const clock = env?.clock ?? fakeClock()
    const stub = env?.stub ?? creditFacilitator(clock)
    const handled: string[] = []
    const paid = pixPaywall({
      facilitatorUrl: FACILITATOR,
      token: TOKEN,
      fetch: stub.fetch,
      now: clock.now,
      ...extra,
    })
    const hono = new Hono<{ Variables: Px402Variables }>()
    hono.get("/cotacao", paid(route), (c) => {
      handled.push("cotacao")
      return c.json({ px402: c.get("px402") })
    })
    hono.get("/boom", paid(route), () => {
      handled.push("boom")
      throw new Error("handler exploded")
    })
    return { hono, stub, clock, handled }
  }

  test("deposit then voucher: 200 with receipt and the credit in c.get('px402')", async () => {
    const { hono, stub, clock, handled } = app()
    const first = await hono.request(URL_PETR4)
    expect(first.status).toBe(402)
    const offer = creditOfferOf(decodePaymentRequired(first.headers.get("PAYMENT-REQUIRED") ?? ""))
    const key = await generateCreditKey()
    const deposit = await signedRequest(key, offer, clock)
    const paidRes = await hono.request(deposit.request)
    expect(paidRes.status).toBe(200)
    const receipt = decodeSettlementResponse(paidRes.headers.get("PAYMENT-RESPONSE") ?? "")
    const body = (await paidRes.json()) as { px402: Record<string, unknown> }
    expect(body.px402).toEqual({
      chargeId: receipt.transaction,
      amount: "5",
      credit: (receipt.extensions?.credit as { info: unknown } | undefined)?.info,
    })
    const voucher = await signedRequest(key, offer, clock, { type: "voucher", url: URL_VALE3 })
    expect((await hono.request(voucher.request)).status).toBe(200)
    expect(handled).toEqual(["cotacao", "cotacao"])
    expect(await stub.balance(key.publicKey)).toBe(1990)
  })

  test("a handler that throws gets its debit reversed", async () => {
    const { hono, stub, clock, handled } = app()
    const offer = creditOfferOf(
      decodePaymentRequired((await hono.request(URL_PETR4)).headers.get("PAYMENT-REQUIRED") ?? ""),
    )
    const key = await generateCreditKey()
    const deposit = await signedRequest(key, offer, clock, { url: `${ORIGIN}/boom` })
    const res = await hono.request(deposit.request)
    expect(res.status).toBe(500)
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull()
    expect(handled).toEqual(["boom"])
    await settledReverses(stub, 1)
    expect(stub.callsTo("/credit/reverse")).toHaveLength(1)
    expect(await stub.balance(key.publicKey)).toBe(2000)
  })

  test("I5: with the facilitator down or refusing, the handler never runs", async () => {
    const { hono, stub, clock, handled } = app(undefined, { facilitatorTimeoutMs: 10 })
    const offer = creditOfferOf(
      decodePaymentRequired((await hono.request(URL_PETR4)).headers.get("PAYMENT-REQUIRED") ?? ""),
    )
    const key = await generateCreditKey()
    const replies: Override[] = [
      () => json({ error: "down" }, 500),
      () => new Promise<Response>(() => {}),
      () => new Response("garbage"),
      () => json({ error: "not_found" }, 404),
      () =>
        json({ success: false, errorReason: "credit_frozen", transaction: "", network: "pix:br" }),
    ]
    for (const reply of replies) {
      stub.reply("/credit/settle", reply)
      const { request } = await signedRequest(key, offer, clock)
      const res = await hono.request(request)
      expect([502, 402]).toContain(res.status)
    }
    expect(handled).toHaveLength(0)
  })
})
