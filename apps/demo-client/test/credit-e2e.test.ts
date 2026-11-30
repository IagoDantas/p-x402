import { describe, expect, test } from "bun:test"
import { type CreditReceiptEvent, wrapFetch } from "@p-x402/client"
import {
  base64UrlEncode,
  type CreditStatement,
  CreditStatementSchema,
  canonicalRequestUrl,
  decodePaymentRequired,
  decodeSettlementResponse,
  encodePaymentPayload,
  type FetchLike,
  generateCreditKey,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  isPx402Error,
  type PaymentRequirements,
  type SupportedResponse,
  signCreditProof,
} from "@p-x402/core"
import { createFacilitator } from "@p-x402/facilitator"
import { bunSqliteStore } from "@p-x402/facilitator/stores/bun-sqlite"
import { memoryStore } from "@p-x402/facilitator/stores/memory"
import { createMockPixProvider } from "@p-x402/psp"
import { type Px402Variables, pixPaywall } from "@p-x402/server/hono"
import { Hono } from "hono"

const TOKEN = "e2e-credit-token"
const SELLER = "http://loja.test"
const FACILITATOR = "http://facilitator.test"

const backends: [string, () => ReturnType<typeof memoryStore>][] = [
  ["memoryStore", memoryStore],
  ["bunSqliteStore", () => bunSqliteStore(":memory:")],
]

type Key = Awaited<ReturnType<typeof generateCreditKey>>

function setup(makeStore: () => ReturnType<typeof memoryStore>, credit = true) {
  let t = Date.parse("2026-11-30T12:00:00Z")
  const now = () => t
  const mock = createMockPixProvider({ now })
  const store = makeStore()
  const facilitator = createFacilitator({
    provider: mock,
    store,
    merchants: [{ id: "loja1", token: TOKEN, payTo: "loja1" }],
    now,
    pspCacheMs: 0,
    merchantRateLimit: { limit: 100_000, windowMs: 60_000 },
    ...(credit ? { credit: {} } : {}),
  })
  mock.setWebhookSink(async (request) => facilitator.fetch(request))
  const facilitatorFetch = async (request: Request) => facilitator.fetch(request)

  const runs = new Map<string, number>()
  const ran = (path: string) => runs.set(path, (runs.get(path) ?? 0) + 1)
  const seller = new Hono<{ Variables: Px402Variables }>()
  const pix = pixPaywall({
    facilitatorUrl: FACILITATOR,
    token: TOKEN,
    fetch: facilitatorFetch,
    now,
    ipRateLimit: { limit: 100_000, windowMs: 60_000 },
    getClientIp: () => "203.0.113.7",
  })
  seller.get("/cotacao", pix({ amount: 5, credit: { deposit: 2000 } }), (c) => {
    ran("/cotacao")
    return c.json({ ok: true, debit: c.get("px402").chargeId })
  })
  seller.get("/cara", pix({ amount: 50, credit: { deposit: 2050 } }), (c) => {
    ran("/cara")
    return c.json({ ok: true })
  })
  seller.get("/misto", pix({ amount: 500, credit: { deposit: 2000, perCall: true } }), (c) => {
    ran("/misto")
    return c.json({ ok: true, chargeId: c.get("px402").chargeId })
  })
  seller.get("/falha", pix({ amount: 5, credit: { deposit: 2000 } }), (c) => {
    ran("/falha")
    return c.json({ error: "temporário" }, 500)
  })
  const sellerFetch = async (request: Request) => seller.fetch(request)

  async function statement(creditId: string): Promise<CreditStatement> {
    const response = await facilitator.fetch(
      new Request(`${FACILITATOR}/credit/${creditId}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    )
    expect(response.status).toBe(200)
    return CreditStatementSchema.parse(await response.json())
  }

  return {
    now,
    advance: (ms: number) => {
      t += ms
    },
    mock,
    facilitator,
    sellerFetch,
    runs: (path: string) => runs.get(path) ?? 0,
    statement,
  }
}

type Env = ReturnType<typeof setup>

/** A client that pays each deposit at once, with a fetch spy. */
function buyer(env: Env, options: { credit?: boolean; maxDeposit?: number } = {}) {
  const paid: string[] = []
  const receipts: CreditReceiptEvent[] = []
  const seen: { status: number; signed: boolean; header: string | null }[] = []
  const spy: FetchLike = async (request) => {
    const header = request.headers.get(HEADER_PAYMENT_SIGNATURE)
    const response = await env.sellerFetch(request)
    seen.push({ status: response.status, signed: header !== null, header })
    return response
  }
  const fetchPaid = wrapFetch(spy, {
    payer: {
      async pay(charge) {
        paid.push(charge.chargeId)
        await env.mock.simulatePayment(charge.chargeId)
      },
    },
    ...(options.credit === false ? {} : { credit: { onReceipt: (e) => receipts.push(e) } }),
    policy: {
      maxPerRequest: 1000,
      maxTotal: 10_000,
      maxDeposit: options.maxDeposit ?? 2000,
      maxCreditPerCall: 100,
    },
    now: env.now,
    sleep: async (ms) => env.advance(ms),
  })
  return { fetchPaid, paid, receipts, seen }
}

function sum(s: CreditStatement): number {
  return s.entries.reduce((total, e) => total + Number(e.amount), 0)
}

function kinds(s: CreditStatement) {
  const count = (kind: string) => s.entries.filter((e) => e.kind === kind).length
  return { deposit: count("deposit"), debit: count("debit"), reversal: count("reversal") }
}

function failureOf(response: Response) {
  const header = response.headers.get(HEADER_PAYMENT_RESPONSE)
  return header === null ? undefined : decodeSettlementResponse(header)
}

/** Signs a proof by hand, as the client would: a deposit when `chargeId` is set, else a voucher. */
async function signedHeader(
  env: Env,
  key: Key,
  offer: PaymentRequirements,
  url: string,
  chargeId?: string,
): Promise<string> {
  const fields = {
    method: "GET",
    url: canonicalRequestUrl(url),
    payTo: offer.payTo,
    maxAmount: "100",
    chargeId: chargeId ?? "",
    timestamp: Math.floor(env.now() / 1000),
    nonce: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
  }
  const signature = await signCreditProof(key.keyPair.privateKey, fields)
  const proof = {
    publicKey: key.publicKey,
    maxAmount: fields.maxAmount,
    timestamp: fields.timestamp,
    nonce: fields.nonce,
    signature,
  }
  if (chargeId !== undefined) {
    return encodePaymentPayload({
      x402Version: 2,
      accepted: offer,
      payload: {
        type: "deposit",
        publicKey: proof.publicKey,
        chargeId,
        maxAmount: proof.maxAmount,
        timestamp: proof.timestamp,
        nonce: proof.nonce,
        signature,
      },
    })
  }
  return encodePaymentPayload({
    x402Version: 2,
    accepted: { ...offer, extra: { paymentFlow: "upfront", resourceUrl: fields.url } },
    payload: { type: "voucher", ...proof },
  })
}

async function creditOffer(env: Env, url: string) {
  const response = await env.sellerFetch(new Request(url))
  expect(response.status).toBe(402)
  const required = decodePaymentRequired(response.headers.get(HEADER_PAYMENT_REQUIRED) ?? "")
  const offer = required.accepts.find((a) => a.scheme === "credit")
  if (offer === undefined) throw new Error("no credit offer")
  const deposit = offer.extra?.deposit as { extra: { chargeId: string } }
  return { offer, chargeId: deposit.extra.chargeId }
}

for (const [storeName, makeStore] of backends) {
  describe(`prepaid credit end to end (${storeName})`, () => {
    test("I1: 100 concurrent vouchers on R$ 20,00 at R$ 0,50 → 40 × 200, 60 × 402, 40 handler runs", async () => {
      const env = setup(makeStore)
      const url = `${SELLER}/cara`
      const key = await generateCreditKey()
      const { offer, chargeId } = await creditOffer(env, url)
      await env.mock.simulatePayment(chargeId)
      const first = await env.sellerFetch(
        new Request(url, {
          headers: {
            [HEADER_PAYMENT_SIGNATURE]: await signedHeader(env, key, offer, url, chargeId),
          },
        }),
      )
      expect(first.status).toBe(200)
      const info = failureOf(first)?.extensions?.credit as { info: { creditId: string } }
      const creditId = info.info.creditId
      expect((await env.statement(creditId)).balance).toBe("2000")
      expect(env.runs("/cara")).toBe(1)

      const headers = await Promise.all(
        Array.from({ length: 100 }, () => signedHeader(env, key, offer, url)),
      )
      const responses = await Promise.all(
        headers.map((header) =>
          env.sellerFetch(new Request(url, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } })),
        ),
      )
      const ok = responses.filter((r) => r.status === 200)
      const refused = responses.filter((r) => r.status === 402)
      expect(ok.length).toBe(40)
      expect(refused.length).toBe(60)
      for (const r of refused) expect(failureOf(r)?.errorReason).toBe("credit_insufficient")
      expect(env.runs("/cara")).toBe(41)

      const s = await env.statement(creditId)
      expect(s.balance).toBe("0")
      expect(sum(s)).toBe(0)
      expect(kinds(s)).toEqual({ deposit: 1, debit: 41, reversal: 0 })
    })

    test("400 calls on one deposit, the 401st tops up the same credit, a replay is refused", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid, receipts, seen } = buyer(env)
      for (let n = 1; n <= 400; n++) {
        const response = await fetchPaid(`${SELLER}/cotacao?n=${n}`)
        expect(response.status).toBe(200)
      }
      expect(paid).toEqual(["pix_char_mock_0001"])
      // One 402 (call 1); every later call is one signed request with no 402 first.
      expect(seen.filter((s) => s.status === 402).length).toBe(1)
      expect(seen.length).toBe(2 + 399)
      expect(receipts.length).toBe(400)
      const balances = receipts.map((r) => Number(r.balance))
      expect(balances[0]).toBe(1995)
      expect(balances.at(-1)).toBe(0)
      for (let i = 1; i < balances.length; i++) expect(balances[i]).toBe((balances[i - 1] ?? 0) - 5)
      const creditId = receipts[0]?.creditId ?? ""
      const call400 = seen.at(-1)?.header ?? ""

      const topUp = await fetchPaid(`${SELLER}/cotacao?n=401`)
      expect(topUp.status).toBe(200)
      const tail = seen.slice(401).map((s) => s.status)
      expect(tail[0]).toBe(402)
      expect(tail.at(-1)).toBe(200)
      expect(paid).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
      const last = receipts.at(-1)
      expect(last?.creditId).toBe(creditId)
      expect(last?.balance).toBe("1995")
      expect(last?.deposit).toEqual({ chargeId: "pix_char_mock_0002", amount: "2000" })
      expect(fetchPaid.spent).toBe(4000)

      const replay = await env.sellerFetch(
        new Request(`${SELLER}/cotacao?n=400`, {
          headers: { [HEADER_PAYMENT_SIGNATURE]: call400 },
        }),
      )
      expect(replay.status).toBe(402)
      expect(failureOf(replay)?.errorReason).toBe("credit_proof_replayed")
      expect(replay.headers.get(HEADER_PAYMENT_REQUIRED)).toBeNull()

      const s = await env.statement(creditId)
      expect(kinds(s)).toEqual({ deposit: 2, debit: 401, reversal: 0 })
      expect(s.balance).toBe("1995")
      expect(sum(s)).toBe(1995)
      expect(env.runs("/cotacao")).toBe(401)
      expect(env.mock.calls.createCharge).toBe(2)
    })

    test("I10: a disputed deposit freezes the credit; the client drops it and starts a new key", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid, receipts, seen } = buyer(env)
      expect((await fetchPaid(`${SELLER}/cotacao`)).status).toBe(200)
      const frozenId = receipts[0]?.creditId ?? ""
      await env.mock.simulateDispute("pix_char_mock_0001")
      const frozen = await env.statement(frozenId)
      expect(frozen.frozen).toBe(true)

      const before = seen.length
      const response = await fetchPaid(`${SELLER}/cotacao`)
      expect(response.status).toBe(200)
      const after = seen.slice(before)
      // voucher → 402 credit_frozen (no offer), then plain → 402 offer, then a new deposit.
      expect(after[0]?.status).toBe(402)
      expect(after[0]?.signed).toBe(true)
      expect(env.runs("/cotacao")).toBe(2)
      expect(paid).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
      expect(receipts.at(-1)?.creditId).not.toBe(frozenId)
      const still = await env.statement(frozenId)
      expect(still.balance).toBe("1995")
      expect(kinds(still)).toEqual({ deposit: 1, debit: 1, reversal: 0 })
    })

    test("I10: a voucher on a frozen credit gets 402 credit_frozen with no offer and no handler run", async () => {
      const env = setup(makeStore)
      const url = `${SELLER}/cotacao`
      const key = await generateCreditKey()
      const { offer, chargeId } = await creditOffer(env, url)
      await env.mock.simulatePayment(chargeId)
      const header = await signedHeader(env, key, offer, url, chargeId)
      const first = await env.sellerFetch(
        new Request(url, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } }),
      )
      expect(first.status).toBe(200)
      await env.mock.simulateRefund(chargeId)
      const voucher = await env.sellerFetch(
        new Request(url, {
          headers: { [HEADER_PAYMENT_SIGNATURE]: await signedHeader(env, key, offer, url) },
        }),
      )
      expect(voucher.status).toBe(402)
      expect(failureOf(voucher)?.errorReason).toBe("credit_frozen")
      expect(voucher.headers.get(HEADER_PAYMENT_REQUIRED)).toBeNull()
      expect(env.runs("/cotacao")).toBe(1)
    })

    test("I6: a failing handler reverses the debit, keeps the deposit, and the pending deposit is resent elsewhere", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid, receipts } = buyer(env)
      const failed = await fetchPaid(`${SELLER}/falha`)
      expect(failed.status).toBe(500)
      expect(failed.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull()
      expect(env.runs("/falha")).toBe(1)
      expect(receipts).toEqual([])

      // No receipt confirmed the deposit, so the next 402 resends it instead of paying again.
      const ok = await fetchPaid(`${SELLER}/cotacao`)
      expect(ok.status).toBe(200)
      expect(paid).toEqual(["pix_char_mock_0001"])
      const receipt = receipts[0]
      expect(receipt?.deposit).toEqual({ chargeId: "pix_char_mock_0001", amount: "2000" })
      expect(receipt?.balance).toBe("1995")
      const s = await env.statement(receipt?.creditId ?? "")
      expect(kinds(s)).toEqual({ deposit: 1, debit: 2, reversal: 1 })
      expect(sum(s)).toBe(1995)
    })

    test("per-call fallback: a deposit above maxDeposit pays exact when offered, else throws", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid, receipts } = buyer(env, { maxDeposit: 1000 })
      const response = await fetchPaid(`${SELLER}/misto`)
      expect(response.status).toBe(200)
      expect(paid).toEqual(["pix_char_mock_0001"])
      expect(receipts).toEqual([])
      const receipt = failureOf(response)
      expect(receipt).toEqual({
        success: true,
        transaction: "pix_char_mock_0001",
        network: "pix:br",
        amount: "500",
      })
      expect(fetchPaid.spent).toBe(500)

      const error = await fetchPaid(`${SELLER}/cotacao`).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(isPx402Error(error) && error.code).toBe("policy_exceeded")
      expect(isPx402Error(error) && error.details?.reason).toBe("max_deposit")
      expect(env.runs("/cotacao")).toBe(0)
    })

    test("off by default: no /credit routes, one /supported kind, the handler never runs unpaid", async () => {
      const env = setup(makeStore, false)
      const settle = await env.facilitator.fetch(
        new Request(`${FACILITATOR}/credit/settle`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: "{}",
        }),
      )
      expect(settle.status).toBe(404)
      const supported = (await (
        await env.facilitator.fetch(new Request(`${FACILITATOR}/supported`))
      ).json()) as SupportedResponse
      expect(supported.kinds.length).toBe(1)

      // A credit route in front of a facilitator without credit: 502, never the handler.
      const { fetchPaid } = buyer(env)
      const response = await fetchPaid(`${SELLER}/cotacao`)
      expect(response.status).toBe(502)
      expect(env.runs("/cotacao")).toBe(0)
    })

    test("off by default: a client without credit pays [exact, credit] per call and refuses credit-only", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid } = buyer(env, { credit: false })
      const response = await fetchPaid(`${SELLER}/misto`)
      expect(response.status).toBe(200)
      expect(((await response.json()) as { chargeId: string }).chargeId).toBe("pix_char_mock_0001")
      expect(paid).toEqual(["pix_char_mock_0001"])

      const error = await fetchPaid(`${SELLER}/cotacao`).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(isPx402Error(error) && error.code).toBe("no_supported_requirements")
      expect(paid.length).toBe(1)
    })
  })
}
