import { describe, expect, test } from "bun:test"
import {
  type CreditPayload,
  CreditPaymentPayloadSchema,
  canonicalRequestUrl,
  creditIdFor,
  decodePaymentPayload,
  decodePaymentRequired,
  encodePaymentRequired,
  encodeSettlementResponse,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  isPx402Error,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type Px402Error,
  verifyCreditProof,
} from "@p-x402/core"
import {
  type CreditReceiptEvent,
  type PaymentEvent,
  type WrapFetchOptions,
  wrapFetch,
} from "../src"
import { brCode, countingPayer, EXPIRES_AT, fakeClock, ORIGIN, pixRequirements } from "./helpers"

const MERCHANT = "loja1"
const PAY_TO = "loja-exemplo"
const CREDIT_EXPIRES_AT = "2026-12-25T15:00:00.000Z"
const COTACAO = `${ORIGIN}/cotacao?ativo=PETR4`

async function caught(promise: Promise<unknown>): Promise<Px402Error> {
  try {
    await promise
  } catch (error) {
    if (isPx402Error(error)) return error
    throw error
  }
  throw new Error("expected a Px402Error")
}

interface Sent {
  method: string
  url: string
  signature: string | null
  /** The decoded PAYMENT-SIGNATURE, when there is one. */
  payment?: PaymentPayload
  credit?: CreditPayload
}

interface StubOptions {
  price?: number
  deposit?: number
  /** Also offer per-call exact, first. */
  perCall?: boolean
  /** settlement_pending answers a deposit gets before its charge counts as paid. */
  pendingPolls?: number
  /** The handler behind the paywall. */
  handler?: (request: Request) => Response
  /** Answers instead of the paywall when it returns a response. */
  intercept?: (sent: Sent, index: number) => Response | undefined
}

function settlementHeader(value: Parameters<typeof encodeSettlementResponse>[0]) {
  return { [HEADER_PAYMENT_RESPONSE]: encodeSettlementResponse(value) }
}

function refusal(errorReason: string, retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: errorReason }), {
    status: 402,
    headers: {
      ...settlementHeader({ success: false, errorReason, transaction: "", network: "pix:br" }),
      ...(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
    },
  })
}

/**
 * A seller that speaks the paywall's credit wire (doc sections 3 and 7) with an in-memory ledger.
 * It verifies every proof against the request it received, so a client bug fails the test.
 */
function creditServer(options: StubOptions = {}) {
  const price = options.price ?? 5
  const depositAmount = options.deposit ?? 2000
  const paid = new Set<string>()
  const polls = new Map<string, number>()
  const balances = new Map<string, number>()
  const depositOwner = new Map<string, string>()
  const nonces = new Set<string>()
  const sent: Sent[] = []
  let charges = 0
  let debits = 0
  let handlerRuns = 0

  function depositRequirements(): PaymentRequirements {
    charges += 1
    return {
      scheme: "exact",
      network: "pix:br",
      amount: String(depositAmount),
      asset: "BRL",
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
      extra: {
        paymentFlow: "upfront",
        assetTransferMethod: "pix-charge",
        provider: "mock",
        resourceUrl: `${ORIGIN}/`,
        chargeId: `pix_char_mock_${String(charges).padStart(4, "0")}`,
        brCode: brCode((depositAmount / 100).toFixed(2)),
        expiresAt: EXPIRES_AT,
      },
    }
  }

  function offer(resourceUrl: string, error: string, failure?: Record<string, string>): Response {
    const credit: PaymentRequirements = {
      scheme: "credit",
      network: "pix:br",
      amount: String(price),
      asset: "BRL",
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { paymentFlow: "upfront", resourceUrl, deposit: depositRequirements() },
    }
    const accepts = options.perCall
      ? [pixRequirements({ amount: "500", extra: { resourceUrl } }), credit]
      : [credit]
    const required: PaymentRequired = {
      x402Version: 2,
      error,
      resource: { url: resourceUrl },
      accepts,
    }
    return new Response(JSON.stringify(required), {
      status: 402,
      headers: { [HEADER_PAYMENT_REQUIRED]: encodePaymentRequired(required), ...failure },
    })
  }

  const fetch = async (request: Request): Promise<Response> => {
    const url = canonicalRequestUrl(request.url)
    const signature = request.headers.get(HEADER_PAYMENT_SIGNATURE)
    const entry: Sent = { method: request.method, url, signature }
    if (signature !== null) {
      try {
        entry.payment = decodePaymentPayload(signature)
      } catch {
        // answered below as invalid_payload
      }
      const parsed = CreditPaymentPayloadSchema.safeParse(entry.payment)
      if (parsed.success) entry.credit = parsed.data.payload
    }
    sent.push(entry)
    const intercepted = options.intercept?.(entry, sent.length - 1)
    if (intercepted) return intercepted

    if (signature === null) return offer(url, "payment_required")
    if (entry.payment?.accepted.scheme === "exact") {
      handlerRuns += 1
      return new Response("per-call ok")
    }
    const p = entry.credit
    if (p === undefined) {
      return new Response(JSON.stringify({ error: "invalid_payload" }), {
        status: 400,
        headers: settlementHeader({
          success: false,
          errorReason: "invalid_payload",
          transaction: "",
          network: "pix:br",
        }),
      })
    }
    const chargeId = p.type === "deposit" ? p.chargeId : ""
    const fields = {
      method: request.method,
      url,
      payTo: PAY_TO,
      maxAmount: p.maxAmount,
      chargeId,
      timestamp: p.timestamp,
      nonce: p.nonce,
    }
    if (!(await verifyCreditProof(p.publicKey, fields, p.signature))) {
      return refusal("credit_proof_invalid")
    }
    if (nonces.has(p.nonce)) return refusal("credit_proof_replayed")
    nonces.add(p.nonce)
    if (price > Number(p.maxAmount)) return refusal("amount_mismatch")
    const creditId = await creditIdFor(MERCHANT, p.publicKey)
    let deposit: { chargeId: string; amount: string } | undefined
    if (p.type === "deposit") {
      const seen = polls.get(chargeId) ?? 0
      if (!paid.has(chargeId) || seen < (options.pendingPolls ?? 0)) {
        polls.set(chargeId, seen + 1)
        return offerless("settlement_pending", "1")
      }
      const owner = depositOwner.get(chargeId)
      if (owner === undefined) {
        depositOwner.set(chargeId, p.publicKey)
        balances.set(p.publicKey, (balances.get(p.publicKey) ?? 0) + depositAmount)
      } else if (owner !== p.publicKey) {
        return refusal("charge_already_consumed")
      }
      deposit = { chargeId, amount: String(depositAmount) }
    }
    const balance = balances.get(p.publicKey)
    const info = (b: number) => ({ creditId, balance: String(b), expiresAt: CREDIT_EXPIRES_AT })
    if (balance === undefined || balance < price) {
      const reason = balance === undefined ? "credit_not_found" : "credit_insufficient"
      return offer(
        url,
        reason,
        settlementHeader({
          success: false,
          errorReason: reason,
          transaction: "",
          network: "pix:br",
          ...(balance === undefined ? {} : { extensions: { credit: { info: info(balance) } } }),
        }),
      )
    }
    balances.set(p.publicKey, balance - price)
    handlerRuns += 1
    const response = options.handler?.(request) ?? new Response("ok")
    if (response.status < 200 || response.status >= 300) {
      balances.set(p.publicKey, balance) // the paywall reverses the debit
      return response
    }
    const headers = new Headers(response.headers)
    const receipt = settlementHeader({
      success: true,
      transaction: `dbt_${(++debits).toString(16).padStart(32, "0")}`,
      network: "pix:br",
      amount: String(price),
      extensions: {
        credit: {
          info: { ...info(balance - price), ...(deposit === undefined ? {} : { deposit }) },
        },
      },
    })
    headers.set(HEADER_PAYMENT_RESPONSE, receipt[HEADER_PAYMENT_RESPONSE])
    return new Response(response.body, { status: response.status, headers })
  }

  function offerless(errorReason: string, retryAfter: string): Response {
    return refusal(errorReason, retryAfter)
  }

  return {
    fetch,
    sent,
    paid,
    balances,
    offer,
    get charges() {
      return charges
    },
    get handlerRuns() {
      return handlerRuns
    },
  }
}

type Server = ReturnType<typeof creditServer>

/** A payer that marks the charge paid at the stub, like simulatePayer does at the PSP. */
function payingPayer(server: Server) {
  return countingPayer(async (charge) => {
    server.paid.add(charge.chargeId)
  })
}

function buyer(server: Server, extra: Partial<WrapFetchOptions> = {}) {
  const { payer, charges } = payingPayer(server)
  const receipts: CreditReceiptEvent[] = []
  const payments: PaymentEvent[] = []
  const clock = fakeClock()
  const paid = wrapFetch(server.fetch, {
    payer,
    credit: { onReceipt: (event) => receipts.push(event) },
    onPayment: (event) => payments.push(event),
    now: clock.now,
    sleep: clock.sleep,
    ...extra,
  })
  return { paid, charges, receipts, payments, clock }
}

describe("wrapFetch credit: deposit, voucher, top-up", () => {
  test("the first call pays one deposit and gets a receipt", async () => {
    const server = creditServer()
    const { paid, charges, receipts, payments } = buyer(server)
    const response = await paid(COTACAO)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(charges).toHaveLength(1)
    expect(charges[0]).toMatchObject({
      chargeId: "pix_char_mock_0001",
      amount: "2000",
      resourceUrl: `${ORIGIN}/`,
    })
    expect(paid.spent).toBe(2000)
    expect(server.sent).toHaveLength(2)
    const attempt = server.sent[1]
    expect(attempt?.credit?.type).toBe("deposit")
    expect(Object.keys(attempt?.credit ?? {})).toEqual([
      "type",
      "publicKey",
      "chargeId",
      "maxAmount",
      "timestamp",
      "nonce",
      "signature",
    ])
    expect(attempt?.credit?.maxAmount).toBe("100")
    // The deposit sends the offer verbatim, deposit included, and the resource.
    expect(attempt?.payment?.accepted.extra?.deposit).toBeDefined()
    expect(attempt?.payment?.resource?.url).toBe(COTACAO)
    expect(Object.keys(attempt?.payment ?? {})).toEqual([
      "x402Version",
      "resource",
      "accepted",
      "payload",
    ])
    const publicKey = attempt?.credit?.publicKey ?? ""
    expect(receipts).toEqual([
      {
        origin: ORIGIN,
        transaction: expect.stringMatching(/^dbt_/),
        debited: "5",
        creditId: await creditIdFor(MERCHANT, publicKey),
        balance: "1995",
        expiresAt: CREDIT_EXPIRES_AT,
        deposit: { chargeId: "pix_char_mock_0001", amount: "2000" },
      },
    ])
    expect(payments).toHaveLength(1)
    expect(payments[0]?.chargeId).toBe("pix_char_mock_0001")
    expect(payments[0]?.paymentSignature).toBe(attempt?.signature ?? "")
  })

  test("the second call sends a voucher with no 402 round trip", async () => {
    const server = creditServer()
    const { paid, charges, receipts } = buyer(server)
    await paid(COTACAO)
    const before = server.sent.length
    const other = `${ORIGIN}/cotacao?ativo=VALE3`
    const response = await paid(other)
    expect(response.status).toBe(200)
    expect(server.sent.length - before).toBe(1)
    const voucher = server.sent[before]
    expect(voucher?.credit?.type).toBe("voucher")
    expect(Object.keys(voucher?.credit ?? {})).toEqual([
      "type",
      "publicKey",
      "maxAmount",
      "timestamp",
      "nonce",
      "signature",
    ])
    expect(voucher?.payment?.resource).toBeUndefined()
    expect(voucher?.payment?.accepted.extra).toEqual({
      paymentFlow: "upfront",
      resourceUrl: other,
    })
    expect(charges).toHaveLength(1)
    expect(paid.spent).toBe(2000)
    expect(receipts.at(-1)?.balance).toBe("1990")
    expect(receipts.at(-1)?.deposit).toBeUndefined()
  })

  test("vouchers are pre-emptive only on routes that offered credit", async () => {
    const server = creditServer()
    const { paid } = buyer(server)
    await paid(COTACAO)
    const before = server.sent.length
    await paid(`${ORIGIN}/outra`)
    // Unknown route: plain first, then a voucher (the credit already has a receipt).
    expect(server.sent.slice(before).map((s) => s.credit?.type ?? "plain")).toEqual([
      "plain",
      "voucher",
    ])
    const again = server.sent.length
    await paid(new Request(COTACAO, { method: "POST" }))
    expect(server.sent[again]?.credit).toBeUndefined()
  })

  test("credit_insufficient tops up with the same key into the same credit", async () => {
    const server = creditServer({ price: 5, deposit: 10 })
    const { paid, charges, receipts } = buyer(server)
    for (let i = 0; i < 3; i++) expect((await paid(COTACAO)).status).toBe(200)
    expect(charges.map((c) => c.chargeId)).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
    expect(paid.spent).toBe(20)
    const keys = new Set(server.sent.map((s) => s.credit?.publicKey).filter((k) => k))
    expect(keys.size).toBe(1)
    expect(new Set(receipts.map((r) => r.creditId)).size).toBe(1)
    expect(receipts.map((r) => r.balance)).toEqual(["5", "0", "5"])
    expect(receipts[2]?.deposit?.chargeId).toBe("pix_char_mock_0002")
    // Third call: voucher -> 402 credit_insufficient -> deposit.
    expect(server.sent.slice(-2).map((s) => s.credit?.type)).toEqual(["voucher", "deposit"])
  })

  test("spent counts deposits only, never debits", async () => {
    const server = creditServer({ price: 50, deposit: 100 })
    const { paid } = buyer(server)
    await paid(COTACAO)
    expect(paid.spent).toBe(100)
    await paid(COTACAO)
    expect(paid.spent).toBe(100)
    await paid(COTACAO)
    expect(paid.spent).toBe(200)
  })

  test("10 concurrent first calls pay exactly one deposit", async () => {
    const server = creditServer()
    const { paid, charges, receipts } = buyer(server)
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => paid(`${ORIGIN}/cotacao?ativo=A${i}`)),
    )
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200))
    expect(charges).toHaveLength(1)
    expect(paid.spent).toBe(2000)
    expect(receipts).toHaveLength(10)
    expect(receipts.map((r) => r.balance).sort()).toContain("1950")
    expect(server.sent.filter((s) => s.credit?.type === "deposit")).toHaveLength(1)
  })
})

describe("wrapFetch credit: policy and fallback", () => {
  test("maxDeposit exceeded with exact offered: pays per-call", async () => {
    const server = creditServer({ perCall: true })
    const { paid, charges, receipts } = buyer(server, {
      policy: { maxDeposit: 1000 },
    })
    const response = await paid(COTACAO)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("per-call ok")
    expect(charges).toEqual([expect.objectContaining({ amount: "500" })])
    expect(server.sent[1]?.payment?.accepted.scheme).toBe("exact")
    expect(paid.spent).toBe(500)
    expect(receipts).toHaveLength(0)
    // The route was not remembered: the next call starts plain again.
    await paid(COTACAO)
    expect(server.sent[2]?.signature).toBeNull()
  })

  test("without exact, each failed policy check throws its reason", async () => {
    const cases: Array<[WrapFetchOptions["policy"], StubOptions, string]> = [
      [{ maxDeposit: 1000 }, {}, "max_deposit"],
      [{ maxCreditPerCall: 4 }, { price: 5 }, "max_credit_per_call"],
      [{ maxTotal: 1999 }, {}, "max_total"],
    ]
    for (const [policy, stub, reason] of cases) {
      const server = creditServer(stub)
      const { paid, charges } = buyer(server, { policy })
      const error = await caught(paid(COTACAO))
      expect(error.code).toBe("policy_exceeded")
      expect(error.details?.reason).toBe(reason)
      expect(charges).toHaveLength(0)
      expect(paid.spent).toBe(0)
    }
  })

  test("maxCreditPerCall is signed as maxAmount", async () => {
    const server = creditServer({ price: 7 })
    const { paid } = buyer(server, { policy: { maxCreditPerCall: 7 } })
    expect((await paid(COTACAO)).status).toBe(200)
    expect(server.sent[1]?.credit?.maxAmount).toBe("7")
  })

  test("a non-integer maxCreditPerCall is refused when credit is on", () => {
    const server = creditServer()
    const { payer } = payingPayer(server)
    expect(() =>
      wrapFetch(server.fetch, { payer, credit: {}, policy: { maxCreditPerCall: 1.5 } }),
    ).toThrow("maxCreditPerCall")
    expect(() =>
      wrapFetch(server.fetch, { payer, policy: { maxCreditPerCall: 1.5 } }),
    ).not.toThrow()
  })

  test("a 402 without a credit entry is paid per-call as today", async () => {
    const server = creditServer({
      intercept: (sent) =>
        sent.signature === null
          ? new Response("{}", {
              status: 402,
              headers: {
                [HEADER_PAYMENT_REQUIRED]: encodePaymentRequired({
                  x402Version: 2,
                  resource: { url: COTACAO },
                  accepts: [pixRequirements({ extra: { resourceUrl: COTACAO } })],
                }),
              },
            })
          : undefined,
    })
    const { paid, charges } = buyer(server)
    expect(await (await paid(COTACAO)).text()).toBe("per-call ok")
    expect(charges).toEqual([expect.objectContaining({ amount: "500" })])
  })

  test("unsafe credit offers throw before paying", async () => {
    const tamper: Array<[string, (required: PaymentRequired) => void]> = [
      [
        "resource_origin_mismatch",
        (r) => {
          const extra = r.accepts[0]?.extra as Record<string, unknown>
          extra.resourceUrl = "https://evil.example.net/cotacao"
        },
      ],
      [
        "resource_origin_mismatch",
        (r) => {
          const deposit = r.accepts[0]?.extra?.deposit as PaymentRequirements
          ;(deposit.extra as Record<string, unknown>).resourceUrl = `${ORIGIN}/cotacao`
        },
      ],
      [
        "deposit_pay_to_mismatch",
        (r) => {
          const deposit = r.accepts[0]?.extra?.deposit as PaymentRequirements
          deposit.payTo = "outra-loja"
        },
      ],
      [
        "brcode_amount_mismatch",
        (r) => {
          const deposit = r.accepts[0]?.extra?.deposit as PaymentRequirements
          ;(deposit.extra as Record<string, unknown>).brCode = brCode("200.00")
        },
      ],
    ]
    for (const [reason, mutate] of tamper) {
      const base = creditServer()
      const server = creditServer({
        intercept: (sent) => {
          if (sent.signature !== null) return undefined
          const required = decodePaymentRequired(
            base.offer(COTACAO, "payment_required").headers.get(HEADER_PAYMENT_REQUIRED) ?? "",
          )
          mutate(required)
          return new Response("{}", {
            status: 402,
            headers: { [HEADER_PAYMENT_REQUIRED]: encodePaymentRequired(required) },
          })
        },
      })
      const { paid, charges } = buyer(server)
      const error = await caught(paid(COTACAO))
      expect(error.details?.reason).toBe(reason)
      expect(charges).toHaveLength(0)
      expect(paid.spent).toBe(0)
    }
  })

  test("allowedOrigins applies to credit", async () => {
    const server = creditServer()
    const { paid, charges } = buyer(server, { policy: { allowedOrigins: ["other.example.com"] } })
    const error = await caught(paid(COTACAO))
    expect(error.details?.reason).toBe("origin_not_allowed")
    expect(charges).toHaveLength(0)
  })

  test("a 402 reached through a redirect is refused", async () => {
    const server = creditServer({
      intercept: (sent) => {
        if (sent.signature !== null) return undefined
        const response = creditServer().offer(COTACAO, "payment_required")
        Object.defineProperty(response, "redirected", { value: true })
        return response
      },
    })
    const { paid, charges } = buyer(server)
    const error = await caught(paid(COTACAO))
    expect(error.details?.reason).toBe("redirected")
    expect(charges).toHaveLength(0)
  })

  test("a redirected credit attempt throws and never follows", async () => {
    const server = creditServer({
      intercept: (sent) =>
        sent.credit
          ? new Response(null, { status: 302, headers: { Location: "https://evil.example.net/" } })
          : undefined,
    })
    const { paid } = buyer(server)
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("policy_exceeded")
    expect(error.details?.reason).toBe("redirected")
    expect(server.sent).toHaveLength(2)
  })

  test("payer failure throws payer_failed and leaves no pending deposit", async () => {
    const server = creditServer()
    const payer = {
      async pay() {
        throw new Error("bank down")
      },
    }
    const paid = wrapFetch(server.fetch, { payer, credit: {} })
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("payer_failed")
    expect(paid.spent).toBe(2000)
    // Nothing is pending: the next call never resends that deposit.
    const second = await caught(paid(COTACAO))
    expect(second.code).toBe("payer_failed")
    expect(server.sent.filter((s) => s.credit?.type === "deposit")).toHaveLength(0)
  })
})

describe("wrapFetch credit: answers to an attempt", () => {
  test("settlement_pending retries with fresh proofs and distinct nonces", async () => {
    const server = creditServer({ pendingPolls: 3 })
    const { paid, clock, charges } = buyer(server)
    const response = await paid(COTACAO)
    expect(response.status).toBe(200)
    const deposits = server.sent.filter((s) => s.credit?.type === "deposit")
    expect(deposits).toHaveLength(4)
    expect(new Set(deposits.map((s) => s.credit?.nonce)).size).toBe(4)
    expect(new Set(deposits.map((s) => s.credit?.signature)).size).toBe(4)
    expect(clock.sleeps).toEqual([1000, 1000, 2000])
    expect(charges).toHaveLength(1)
  })

  test("settlement_pending gives up after maxWaitMs and keeps the deposit pending", async () => {
    const server = creditServer({ pendingPolls: 1_000 })
    const { paid, charges } = buyer(server, { retry: { maxWaitMs: 10_000 } })
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("payment_timeout")
    expect(error.details?.chargeId).toBe("pix_char_mock_0001")
    // The next call resends the same deposit rather than paying again.
    const before = server.sent.length
    await caught(paid(COTACAO))
    expect(server.sent[before]?.credit).toMatchObject({
      type: "deposit",
      chargeId: "pix_char_mock_0001",
    })
    expect(charges).toHaveLength(1)
  })

  test("a pending deposit is resent on another route and confirmed by info.deposit", async () => {
    let failFirst = true
    const server = creditServer({
      handler: () => {
        if (failFirst) {
          failFirst = false
          return new Response("boom", { status: 500 })
        }
        return new Response("ok")
      },
    })
    const { paid, charges, receipts } = buyer(server)
    const first = await paid(COTACAO)
    expect(first.status).toBe(500)
    expect(receipts).toHaveLength(0)

    const before = server.sent.length
    const other = await paid(`${ORIGIN}/outra`)
    expect(other.status).toBe(200)
    expect(server.sent.slice(before).map((s) => s.credit?.type ?? "plain")).toEqual([
      "plain",
      "deposit",
    ])
    expect(server.sent.at(-1)?.credit).toMatchObject({ chargeId: "pix_char_mock_0001" })
    expect(receipts[0]?.deposit).toEqual({ chargeId: "pix_char_mock_0001", amount: "2000" })
    expect(receipts[0]?.balance).toBe("1995")
    expect(charges).toHaveLength(1)
    expect(paid.spent).toBe(2000)

    // Confirmed: the next call sends a voucher.
    await paid(COTACAO)
    expect(server.sent.at(-1)?.credit?.type).toBe("voucher")
  })

  test("a non-2xx answer to a voucher is returned unchanged", async () => {
    const server = creditServer({
      handler: (request) =>
        new URL(request.url).search === "?x=404"
          ? new Response("nope", { status: 404 })
          : new Response("ok"),
    })
    const { paid, receipts } = buyer(server)
    await paid(COTACAO)
    const response = await paid(`${ORIGIN}/cotacao?x=404`)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe("nope")
    expect(receipts).toHaveLength(1)
  })

  test("400 invalid_payload on a voucher forgets the route and sends plain once", async () => {
    let creditOn = true
    const server = creditServer({
      intercept: (sent) => {
        if (creditOn) return undefined
        if (sent.credit) {
          return new Response('{"error":"invalid_payload"}', {
            status: 400,
            headers: settlementHeader({
              success: false,
              errorReason: "invalid_payload",
              transaction: "",
              network: "pix:br",
            }),
          })
        }
        return new Response("free now")
      },
    })
    const { paid } = buyer(server)
    await paid(COTACAO)
    creditOn = false
    const response = await paid(COTACAO)
    expect(await response.text()).toBe("free now")
    expect(server.sent.slice(-2).map((s) => s.credit?.type ?? "plain")).toEqual([
      "voucher",
      "plain",
    ])
    await paid(COTACAO)
    expect(server.sent.at(-1)?.signature).toBeNull()
  })

  test("credit_frozen drops the origin's state: a new key, plain once", async () => {
    let freeze = false
    const server = creditServer({
      intercept: (sent) => {
        if (!freeze || sent.credit?.type !== "voucher") return undefined
        freeze = false
        return refusal("credit_frozen")
      },
    })
    const { paid, charges } = buyer(server)
    await paid(COTACAO)
    freeze = true
    const response = await paid(COTACAO)
    expect(response.status).toBe(200)
    const types = server.sent.slice(2).map((s) => s.credit?.type ?? "plain")
    expect(types).toEqual(["voucher", "plain", "deposit"])
    const keys = server.sent.map((s) => s.credit?.publicKey).filter((k) => k)
    expect(new Set(keys).size).toBe(2)
    expect(charges).toHaveLength(2)
  })

  test("credit_frozen twice in one call throws", async () => {
    let freeze = false
    const server = creditServer({
      intercept: (sent) => (freeze && sent.credit ? refusal("credit_frozen") : undefined),
    })
    const { paid, charges } = buyer(server)
    await paid(COTACAO)
    freeze = true
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("credit_frozen")
    expect(server.sent.slice(2).map((s) => s.credit?.type ?? "plain")).toEqual([
      "voucher",
      "plain",
      "deposit",
    ])
    expect(charges).toHaveLength(2)
  })

  test("credit_proof_expired re-signs once, then throws", async () => {
    let expired = 1
    const server = creditServer({
      intercept: (sent) => {
        if (!sent.credit || expired === 0) return undefined
        expired -= 1
        return refusal("credit_proof_expired")
      },
    })
    const { paid } = buyer(server)
    expect((await paid(COTACAO)).status).toBe(200)
    const deposits = server.sent.filter((s) => s.credit?.type === "deposit")
    expect(deposits).toHaveLength(2)
    expect(deposits[0]?.credit?.nonce).not.toBe(deposits[1]?.credit?.nonce)

    const always = creditServer({
      intercept: (sent) => (sent.credit ? refusal("credit_proof_expired") : undefined),
    })
    const error = await caught(buyer(always).paid(COTACAO))
    expect(error.code).toBe("credit_proof_expired")
    expect(always.sent.filter((s) => s.credit)).toHaveLength(2)
  })

  test("a dead deposit charge clears the pending deposit and throws its code", async () => {
    for (const reason of [
      "charge_already_consumed",
      "charge_expired",
      "charge_failed",
      "charge_refunded",
      "charge_disputed",
    ]) {
      let dead = true
      const server = creditServer({
        intercept: (sent) => {
          if (!dead || sent.credit?.type !== "deposit") return undefined
          dead = false
          return refusal(reason)
        },
      })
      const { paid, charges } = buyer(server)
      const error = await caught(paid(COTACAO))
      expect(error.code).toBe(reason as Px402Error["code"])
      // Not pending anymore: the next call pays a new deposit instead of resending the dead one.
      expect((await paid(COTACAO)).status).toBe(200)
      expect(charges.map((c) => c.chargeId)).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
    }
  })

  test("other refusals throw their code, unknown ones payment_rejected", async () => {
    for (const [reason, code] of [
      ["credit_proof_replayed", "credit_proof_replayed"],
      ["amount_mismatch", "amount_mismatch"],
      ["something_new", "payment_rejected"],
    ] as const) {
      const server = creditServer({
        intercept: (sent) => (sent.credit ? refusal(reason) : undefined),
      })
      const error = await caught(buyer(server).paid(COTACAO))
      expect(error.code).toBe(code)
    }
  })

  test("a top-up 402 without an offer throws its reason", async () => {
    const blocked = creditServer({
      intercept: (sent) => (sent.credit ? refusal("credit_expired") : undefined),
    })
    const error = await caught(buyer(blocked).paid(COTACAO))
    expect(error.code).toBe("credit_expired")
  })

  test("one call pays at most one deposit and sends at most 4 credit attempts", async () => {
    // The server keeps answering credit_insufficient with a new offer even after a deposit.
    const server = creditServer({
      intercept: (sent) =>
        sent.credit ? creditServer().offer(sent.url, "credit_insufficient") : undefined,
    })
    const { paid, charges } = buyer(server)
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("payment_rejected")
    expect(error.details?.reason).toBe("max_credit_attempts")
    expect(server.sent.filter((s) => s.credit)).toHaveLength(4)
    expect(charges).toHaveLength(1)
    expect(paid.spent).toBe(2000)
  })

  test("a call that already paid a deposit never pays a second one", async () => {
    // Its deposit is refused as frozen, which does not consume the charge: the paid deposit moves
    // to a new key and is deposited there, never paid again.
    let frozenKey: string | undefined
    const server = creditServer({
      intercept: (sent) => {
        if (!sent.credit) return undefined
        frozenKey ??= sent.credit.publicKey
        return sent.credit.publicKey === frozenKey ? refusal("credit_frozen") : undefined
      },
    })
    const { paid, charges, receipts } = buyer(server)
    expect((await paid(COTACAO)).status).toBe(200)
    expect(server.sent.map((s) => s.credit?.type ?? "plain")).toEqual([
      "plain",
      "deposit",
      "deposit",
    ])
    const [, first, second] = server.sent
    expect(first?.credit).toMatchObject({ chargeId: "pix_char_mock_0001" })
    expect(second?.credit).toMatchObject({ chargeId: "pix_char_mock_0001" })
    expect(second?.credit?.publicKey).not.toBe(first?.credit?.publicKey)
    expect(receipts[0]?.deposit).toEqual({ chargeId: "pix_char_mock_0001", amount: "2000" })
    expect(charges).toHaveLength(1)
    expect(paid.spent).toBe(2000)

    // Frozen again under every key: the call throws, but the paid deposit stays pending and the
    // next call resends it instead of paying a new one.
    const always = creditServer({
      intercept: (sent) => (sent.credit ? refusal("credit_frozen") : undefined),
    })
    const blocked = buyer(always)
    const error = await caught(blocked.paid(COTACAO))
    expect(error.code).toBe("credit_frozen")
    expect(always.sent.map((s) => s.credit?.type ?? "plain")).toEqual([
      "plain",
      "deposit",
      "deposit",
    ])
    await caught(blocked.paid(COTACAO))
    expect(always.sent.at(-1)?.credit).toMatchObject({
      type: "deposit",
      chargeId: "pix_char_mock_0001",
    })
    expect(blocked.charges).toHaveLength(1)
    expect(blocked.paid.spent).toBe(2000)
  })

  test("the caller's own PAYMENT-SIGNATURE is resumed as before", async () => {
    const server = creditServer()
    const { paid } = buyer(server)
    const response = await paid(COTACAO, { headers: { [HEADER_PAYMENT_SIGNATURE]: "e30" } })
    expect(response.status).toBe(400)
    expect(server.sent).toHaveLength(1)
  })
})

describe("wrapFetch without credit (off by default)", () => {
  test("facing [exact, credit] it pays per-call exactly as today", async () => {
    const server = creditServer({ perCall: true })
    const { payer, charges } = payingPayer(server)
    const paid = wrapFetch(server.fetch, { payer })
    const response = await paid(COTACAO)
    expect(await response.text()).toBe("per-call ok")
    expect(charges).toEqual([
      {
        chargeId: "pix_char_mock_0001",
        amount: "500",
        brCode: brCode("5.00"),
        expiresAt: EXPIRES_AT,
        resourceUrl: COTACAO,
      },
    ])
    expect(server.sent.map((s) => s.payment?.accepted.scheme ?? "plain")).toEqual([
      "plain",
      "exact",
    ])
    expect(paid.spent).toBe(500)
  })

  test("facing a credit-only 402 it throws no_supported_requirements", async () => {
    const server = creditServer()
    const { payer, charges } = payingPayer(server)
    const error = await caught(wrapFetch(server.fetch, { payer })(COTACAO))
    expect(error.code).toBe("no_supported_requirements")
    expect(error.details?.accepts).toEqual([{ scheme: "credit", network: "pix:br" }])
    expect(charges).toHaveLength(0)
  })
})

describe("wrapFetch credit: regressions", () => {
  test("a credit_insufficient decided before a concurrent top-up landed sends a voucher, not a second deposit", async () => {
    const server = creditServer({ price: 5, deposit: 8 })
    let hold = false
    let arrived = () => {}
    const bArrived = new Promise<void>((resolve) => {
      arrived = resolve
    })
    let release = () => {}
    const bReleased = new Promise<void>((resolve) => {
      release = resolve
    })
    // B's refusal is decided first but delivered only after A's top-up is done.
    const fetch = async (request: Request) => {
      const response = await server.fetch(request)
      if (hold && response.status === 402 && new URL(request.url).search === "?q=b") {
        hold = false
        arrived()
        await bReleased
      }
      return response
    }
    const { payer, charges } = payingPayer(server)
    const clock = fakeClock()
    const paid = wrapFetch(fetch, { payer, credit: {}, now: clock.now, sleep: clock.sleep })
    expect((await paid(`${ORIGIN}/cotacao?q=1`)).status).toBe(200) // deposit 8, balance 3

    hold = true
    const b = paid(`${ORIGIN}/cotacao?q=b`)
    await bArrived
    expect((await paid(`${ORIGIN}/cotacao?q=a`)).status).toBe(200) // top-up, balance 6
    release()
    expect((await b).status).toBe(200) // a voucher covers it, balance 1

    expect(charges.map((c) => c.chargeId)).toEqual(["pix_char_mock_0001", "pix_char_mock_0003"])
    expect(paid.spent).toBe(16)
    const bSent = server.sent.filter((s) => s.url.endsWith("?q=b"))
    expect(bSent.map((s) => s.credit?.type ?? "plain")).toEqual(["voucher", "voucher"])
  })

  test("a paid top-up refused as credit_frozen is deposited under a new key, never paid again", async () => {
    let firstKey: string | undefined
    const server = creditServer({
      price: 5,
      deposit: 10,
      intercept: (sent) => {
        if (!sent.credit) return undefined
        firstKey ??= sent.credit.publicKey
        const frozenTopUp =
          sent.credit.type === "deposit" &&
          sent.credit.chargeId === "pix_char_mock_0002" &&
          sent.credit.publicKey === firstKey
        return frozenTopUp ? refusal("credit_frozen") : undefined
      },
    })
    const { paid, charges, receipts } = buyer(server)
    expect((await paid(COTACAO)).status).toBe(200) // deposit 0001, balance 5
    expect((await paid(COTACAO)).status).toBe(200) // voucher, balance 0
    // The voucher is refused as insufficient, the top-up 0002 is paid, and its deposit attempt
    // meets a credit frozen meanwhile.
    expect((await paid(COTACAO)).status).toBe(200)
    expect(charges.map((c) => c.chargeId)).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
    expect(receipts[2]?.deposit).toEqual({ chargeId: "pix_char_mock_0002", amount: "10" })
    expect(receipts[2]?.creditId).not.toBe(receipts[0]?.creditId)
    expect(receipts[2]?.balance).toBe("5")
    expect(paid.spent).toBe(20)
    const types = server.sent.slice(3).map((s) => s.credit?.type ?? "plain")
    expect(types).toEqual(["voucher", "deposit", "deposit"])
    // The new credit is spent with a voucher; no third deposit.
    expect((await paid(COTACAO)).status).toBe(200)
    expect(server.sent.at(-1)?.credit?.type).toBe("voucher")
    expect(charges).toHaveLength(2)
  })

  test("an offer for a URL other than the one the client signs is never paid", async () => {
    const elsewhere = `${ORIGIN}/api/cotacao?ativo=PETR4`
    const server: Server = creditServer({
      intercept: (sent) =>
        sent.signature === null ? server.offer(elsewhere, "payment_required") : undefined,
    })
    const { paid, charges } = buyer(server)
    const error = await caught(paid(COTACAO))
    expect(error.code).toBe("policy_exceeded")
    expect(error.details?.reason).toBe("resource_url_mismatch")
    expect(charges).toHaveLength(0)
    expect(paid.spent).toBe(0)
    expect(server.sent).toHaveLength(1)

    // With per-call exact offered next to it, that is paid instead.
    const mixed: Server = creditServer({
      perCall: true,
      intercept: (sent) =>
        sent.signature === null ? mixed.offer(elsewhere, "payment_required") : undefined,
    })
    const other = buyer(mixed)
    const response = await other.paid(COTACAO)
    expect(await response.text()).toBe("per-call ok")
    expect(other.charges.map((c) => c.amount)).toEqual(["500"])
    expect(mixed.sent.map((s) => s.payment?.accepted.scheme ?? "plain")).toEqual(["plain", "exact"])
  })
})
