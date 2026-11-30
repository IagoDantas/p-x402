import { describe, expect, test } from "bun:test"
import { type CreditReceiptEvent, wrapFetch } from "@p-x402/client"
import {
  type CreditStatement,
  CreditStatementSchema,
  type FetchLike,
  HEADER_PAYMENT_SIGNATURE,
  isPx402Error,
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

/** Intercepts seller → facilitator calls; `forward` sends the request on unchanged. */
type FacilitatorHook = (path: string, forward: () => Promise<Response>) => Promise<Response>

function setup(makeStore: () => ReturnType<typeof memoryStore>) {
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
    credit: {},
  })
  mock.setWebhookSink(async (request) => facilitator.fetch(request))
  let hook: FacilitatorHook | undefined
  const reverses: { idempotencyKey: string | null }[] = []
  const facilitatorFetch = async (request: Request) => {
    const path = new URL(request.url).pathname
    if (path === "/credit/reverse") {
      reverses.push({ idempotencyKey: request.headers.get("idempotency-key") })
    }
    const forward = async () => facilitator.fetch(request.clone())
    return hook ? hook(path, forward) : forward()
  }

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
    return c.json({ ok: true })
  })
  seller.get("/barato", pix({ amount: 5, credit: { deposit: 1000 } }), (c) => {
    ran("/barato")
    return c.json({ ok: true })
  })
  seller.get("/cara", pix({ amount: 50, credit: { deposit: 2000 } }), (c) => {
    ran("/cara")
    return c.json({ ok: true })
  })
  // One deposit pays exactly one call, so the second call needs a top-up.
  seller.get("/justo", pix({ amount: 100, credit: { deposit: 100 } }), (c) => {
    ran("/justo")
    return c.json({ ok: true })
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
    store,
    sellerFetch,
    reverses,
    setHook: (next: FacilitatorHook | undefined) => {
      hook = next
    },
    runs: (path: string) => runs.get(path) ?? 0,
    statement,
  }
}

type Env = ReturnType<typeof setup>

interface BuyerOptions {
  /** Client clock offset from facilitator time, in ms. */
  skewMs?: number
  maxWaitMs?: number
  /** Runs inside payer.pay; by default the deposit is paid at once. */
  pay?: (chargeId: string) => Promise<void>
}

function buyer(env: Env, options: BuyerOptions = {}) {
  const paid: string[] = []
  const receipts: CreditReceiptEvent[] = []
  const signed: string[] = []
  const spy: FetchLike = async (request) => {
    const header = request.headers.get(HEADER_PAYMENT_SIGNATURE)
    if (header !== null) signed.push(header)
    return env.sellerFetch(request)
  }
  const skew = options.skewMs ?? 0
  const fetchPaid = wrapFetch(spy, {
    payer: {
      async pay(charge) {
        paid.push(charge.chargeId)
        if (options.pay) await options.pay(charge.chargeId)
        else await env.mock.simulatePayment(charge.chargeId)
      },
    },
    credit: { onReceipt: (e) => receipts.push(e) },
    policy: { maxTotal: 10_000, maxDeposit: 2000, maxCreditPerCall: 100 },
    now: () => env.now() + skew,
    sleep: async (ms) => env.advance(ms),
    ...(options.maxWaitMs !== undefined ? { retry: { maxWaitMs: options.maxWaitMs } } : {}),
  })
  return { fetchPaid, paid, receipts, signed }
}

function kinds(s: CreditStatement) {
  const count = (kind: string) => s.entries.filter((e) => e.kind === kind).length
  return { deposit: count("deposit"), debit: count("debit"), reversal: count("reversal") }
}

for (const [name, makeStore] of backends) {
  describe(`credit regressions end to end (${name})`, () => {
    test("a settle retry with the same key after the proof window gets the committed debit, not credit_proof_expired", async () => {
      const env = setup(makeStore)
      // 55 s behind the facilitator: inside the documented ±60 s tolerance.
      const { fetchPaid, receipts, signed } = buyer(env, { skewMs: -55_000 })
      expect((await fetchPaid(`${SELLER}/cotacao`)).status).toBe(200)

      // The first settle commits, but its answer is lost while the facilitator is slow.
      let lost = 0
      env.setHook(async (path, forward) => {
        if (path !== "/credit/settle" || lost > 0) return forward()
        lost += 1
        await forward()
        env.advance(10_000)
        return new Response("bad gateway", { status: 502 })
      })
      const before = signed.length
      const response = await fetchPaid(`${SELLER}/cotacao`)
      expect(response.status).toBe(200)
      expect(lost).toBe(1)
      // One proof sent: the client was never told to re-sign and pay again.
      expect(signed.length - before).toBe(1)
      expect(env.runs("/cotacao")).toBe(2)
      expect(env.reverses).toHaveLength(0)
      const s = await env.statement(receipts[0]?.creditId ?? "")
      expect(kinds(s)).toEqual({ deposit: 1, debit: 2, reversal: 0 })
      expect(s.balance).toBe("1990")
      expect(receipts[1]?.balance).toBe("1990")
    })

    test("a paid deposit is credited on a credit route with a different deposit amount", async () => {
      const env = setup(makeStore)
      // The PSP confirms only after the client gave up waiting on /barato.
      const { fetchPaid, paid, receipts } = buyer(env, { pay: async () => {}, maxWaitMs: 2_000 })
      const timeout = await fetchPaid(`${SELLER}/barato`).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(isPx402Error(timeout) && timeout.code).toBe("payment_timeout")
      expect(paid).toEqual(["pix_char_mock_0001"])
      await env.mock.simulatePayment("pix_char_mock_0001")

      // /cara asks for 2000 per deposit; the pending 1000 deposit is still taken there.
      const response = await fetchPaid(`${SELLER}/cara`)
      expect(response.status).toBe(200)
      expect(env.runs("/cara")).toBe(1)
      expect(paid).toEqual(["pix_char_mock_0001"])
      expect(fetchPaid.spent).toBe(1000)
      expect(receipts[0]?.deposit).toEqual({ chargeId: "pix_char_mock_0001", amount: "1000" })
      expect(receipts[0]?.balance).toBe("950")
      const s = await env.statement(receipts[0]?.creditId ?? "")
      expect(kinds(s)).toEqual({ deposit: 1, debit: 1, reversal: 0 })
      expect(s.balance).toBe("950")
      expect((await env.store.get("pix_char_mock_0001"))?.consumedAt).not.toBeNull()
    })

    test("a replayed, delivered voucher whose settle answers are lost does not get its debit reversed", async () => {
      const env = setup(makeStore)
      const { fetchPaid, receipts, signed } = buyer(env)
      expect((await fetchPaid(`${SELLER}/cotacao`)).status).toBe(200)
      expect((await fetchPaid(`${SELLER}/cotacao`)).status).toBe(200)
      const delivered = signed.at(-1) ?? ""
      expect(env.runs("/cotacao")).toBe(2)
      const creditId = receipts[0]?.creditId ?? ""
      expect((await env.statement(creditId)).balance).toBe("1990")

      // The same PAYMENT-SIGNATURE again while every settle answer is lost (a facilitator fault).
      env.setHook(async (path, forward) => {
        const answer = await forward()
        return path === "/credit/settle" ? new Response("down", { status: 503 }) : answer
      })
      const replay = await env.sellerFetch(
        new Request(`${SELLER}/cotacao`, { headers: { [HEADER_PAYMENT_SIGNATURE]: delivered } }),
      )
      expect(replay.status).toBe(502)
      expect(env.reverses).toHaveLength(1)
      expect(env.runs("/cotacao")).toBe(2)
      const s = await env.statement(creditId)
      expect(kinds(s)).toEqual({ deposit: 1, debit: 2, reversal: 0 })
      expect(s.balance).toBe("1990")

      // The server's own lost commit is still undone: its reverse carries its own key.
      const response = await fetchPaid(`${SELLER}/cotacao`)
      expect(response.status).toBe(502)
      expect(env.runs("/cotacao")).toBe(2)
      const after = await env.statement(creditId)
      expect(kinds(after)).toEqual({ deposit: 1, debit: 3, reversal: 1 })
      expect(after.balance).toBe("1990")
      expect(env.reverses.every((r) => r.idempotencyKey !== null)).toBe(true)
    })

    test("a URL with a bare '?' gets a deposit the facilitator can verify", async () => {
      const env = setup(makeStore)
      const { fetchPaid, paid, receipts } = buyer(env)
      const first = await fetchPaid(`${SELLER}/cotacao?`)
      expect(first.status).toBe(200)
      expect(paid).toEqual(["pix_char_mock_0001"])
      expect(receipts[0]?.deposit).toEqual({ chargeId: "pix_char_mock_0001", amount: "2000" })
      const second = await fetchPaid(`${SELLER}/cotacao?`)
      expect(second.status).toBe(200)
      expect(env.runs("/cotacao")).toBe(2)
      expect(paid).toHaveLength(1)
      expect(receipts[1]?.balance).toBe("1990")
    })

    test("a top-up refused as credit_frozen is deposited under a new key, not paid again", async () => {
      const env = setup(makeStore)
      let disputeFirst = false
      const { fetchPaid, paid, receipts } = buyer(env, {
        pay: async (chargeId) => {
          await env.mock.simulatePayment(chargeId)
          // The first deposit is disputed while the top-up is in flight.
          if (disputeFirst) await env.mock.simulateDispute("pix_char_mock_0001")
        },
      })
      expect((await fetchPaid(`${SELLER}/justo`)).status).toBe(200)
      expect(receipts[0]?.balance).toBe("0")
      disputeFirst = true

      const response = await fetchPaid(`${SELLER}/justo`)
      expect(response.status).toBe(200)
      expect(env.runs("/justo")).toBe(2)
      expect(paid).toEqual(["pix_char_mock_0001", "pix_char_mock_0002"])
      expect(fetchPaid.spent).toBe(200)
      const topUp = receipts[1]
      expect(topUp?.deposit).toEqual({ chargeId: "pix_char_mock_0002", amount: "100" })
      expect(topUp?.creditId).not.toBe(receipts[0]?.creditId)
      expect((await env.statement(topUp?.creditId ?? "")).balance).toBe("0")
      expect((await env.store.get("pix_char_mock_0002"))?.consumedAt).not.toBeNull()
    })
  })
}
