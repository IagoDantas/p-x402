import { describe, expect, test } from "bun:test"
import {
  base64UrlEncode,
  type CreditPaymentRequirements,
  type CreditProofFields,
  type CreditReverseResponse,
  type CreditSettleRequest,
  type CreditStatement,
  creditIdFor,
  generateCreditKey,
  type PixPaymentRequirements,
  Px402Error,
  readCreditReceiptInfo,
  type SettlementResponse,
  type SupportedResponse,
  signCreditProof,
} from "@p-x402/core"
import { createMockPixProvider } from "@p-x402/psp"
import { createFacilitator, type FacilitatorOptions } from "../src/app"
import { loadConfig } from "../src/config"
import type { ChargeStore, CreditLedger } from "../src/store"
import { bunSqliteStore } from "../src/stores/bun-sqlite"
import { memoryStore } from "../src/stores/memory"

type Store = ChargeStore & CreditLedger
type Buyer = Awaited<ReturnType<typeof generateCreditKey>>

const T0 = Date.parse("2026-11-30T12:00:00.000Z")
const ORIGIN = "https://api.example.com"
const ROOT = `${ORIGIN}/`
const URL_A = `${ORIGIN}/cotacao?ativo=PETR4`
const MERCHANTS = [
  { id: "loja1", token: "tok-loja1", payTo: "loja1" },
  { id: "loja2", token: "tok-loja2", payTo: "loja2" },
]

const backends: [string, () => Store][] = [
  ["memoryStore", memoryStore],
  ["bunSqliteStore", () => bunSqliteStore(":memory:")],
]

const randomNonce = () => base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)))

interface ProofOptions {
  deposit?: PixPaymentRequirements
  method?: string
  url?: string
  price?: string
  payTo?: string
  maxAmount?: string
  nonce?: string
  timestamp?: number
  /** Signs these values instead of the ones sent. */
  signed?: Partial<CreditProofFields>
}

/** `credit: null` builds a facilitator without credit. */
function setup(makeStore: () => Store, credit: FacilitatorOptions["credit"] | null = {}) {
  let t = T0
  const now = () => t
  const mock = createMockPixProvider({ now })
  const store = makeStore()
  const app = createFacilitator({
    provider: mock,
    store,
    merchants: MERCHANTS,
    now,
    ...(credit ? { credit } : {}),
  })

  async function post(
    path: string,
    body: unknown,
    token: string | null = "tok-loja1",
    headers: Record<string, string> = {},
  ) {
    const all: Record<string, string> = { "content-type": "application/json", ...headers }
    if (token !== null) all.authorization = `Bearer ${token}`
    return app.request(path, {
      method: "POST",
      headers: all,
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  }

  /** A deposit charge for the origin root, paid unless `pay` is false. */
  async function depositCharge(amount = "2050", token = "tok-loja1", pay = true) {
    const res = await post("/pix/charges", { resource: { url: ROOT }, amount }, token)
    expect(res.status).toBe(200)
    const { paymentRequirements } = (await res.json()) as {
      paymentRequirements: PixPaymentRequirements
    }
    if (pay) await mock.simulatePayment(paymentRequirements.extra.chargeId)
    return paymentRequirements
  }

  async function request(buyer: Buyer, o: ProofOptions = {}): Promise<CreditSettleRequest> {
    const method = o.method ?? "GET"
    const url = o.url ?? URL_A
    const payTo = o.payTo ?? "loja1"
    const maxAmount = o.maxAmount ?? "100"
    const timestamp = o.timestamp ?? Math.floor(t / 1000)
    const nonce = o.nonce ?? randomNonce()
    const chargeId = o.deposit?.extra.chargeId ?? ""
    const requirements: CreditPaymentRequirements = {
      scheme: "credit",
      network: "pix:br",
      amount: o.price ?? "50",
      asset: "BRL",
      payTo,
      maxTimeoutSeconds: 300,
      extra: {
        paymentFlow: "upfront",
        resourceUrl: url,
        ...(o.deposit ? { deposit: structuredClone(o.deposit) } : {}),
      },
    }
    const fields = { method, url, payTo, maxAmount, chargeId, timestamp, nonce, ...o.signed }
    const signature = await signCreditProof(buyer.keyPair.privateKey, fields)
    const common = { publicKey: buyer.publicKey, maxAmount, timestamp, nonce, signature }
    return {
      x402Version: 2,
      method,
      paymentPayload: {
        x402Version: 2,
        accepted: structuredClone(requirements),
        payload: o.deposit
          ? { type: "deposit", ...common, chargeId }
          : { type: "voucher", ...common },
      },
      paymentRequirements: requirements,
    }
  }

  async function settle(
    body: unknown,
    key: string | null = crypto.randomUUID(),
    token = "tok-loja1",
  ) {
    const res = await post(
      "/credit/settle",
      body,
      token,
      key === null ? {} : { "idempotency-key": key },
    )
    return { status: res.status, json: (await res.json()) as SettlementResponse }
  }

  /** `key` is the Idempotency-Key of the settle attempt being undone (null: no header). */
  async function reverse(body: unknown, token = "tok-loja1", key: string | null = "rev-key") {
    const res = await post(
      "/credit/reverse",
      body,
      token,
      key === null ? {} : { "idempotency-key": key },
    )
    return { status: res.status, json: (await res.json()) as CreditReverseResponse }
  }

  async function statement(creditId: string, token = "tok-loja1") {
    const res = await app.request(`/credit/${creditId}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    return { status: res.status, json: (await res.json()) as CreditStatement }
  }

  /** A buyer with a credit at loja1 holding `amount` after its first call of 50. */
  async function funded(amount = "2050") {
    const buyer = await generateCreditKey()
    const deposit = await depositCharge(amount)
    const first = await settle(await request(buyer, { deposit }))
    expect(first.json.success).toBe(true)
    const creditId = await creditIdFor("loja1", buyer.publicKey)
    return { buyer, deposit, first: first.json, creditId }
  }

  return {
    app,
    mock,
    store,
    post,
    depositCharge,
    request,
    settle,
    reverse,
    statement,
    funded,
    now,
    advance: (ms: number) => {
      t += ms
    },
  }
}

const info = (s: SettlementResponse) => readCreditReceiptInfo(s)

describe("credit off by default", () => {
  test("/credit/* are 404 and /supported is unchanged", async () => {
    const f = setup(memoryStore, null)
    const res = await f.post("/credit/settle", {}, "tok-loja1", { "idempotency-key": "k" })
    expect(res.status).toBe(404)
    expect((await f.post("/credit/reverse", {})).status).toBe(404)
    const get = await f.app.request(`/credit/cr_${"A".repeat(43)}`, {
      headers: { authorization: "Bearer tok-loja1" },
    })
    expect(get.status).toBe(404)
    const supported = await f.app.request("/supported")
    expect(await supported.text()).toBe(
      JSON.stringify({
        kinds: [
          {
            x402Version: 2,
            scheme: "exact",
            network: "pix:br",
            extra: { paymentFlow: "upfront", assetTransferMethod: "pix-charge", provider: "mock" },
          },
        ],
        extensions: [],
        signers: {},
      }),
    )
  })

  test("credit with a store that has no ledger throws", () => {
    const inner = memoryStore()
    const plain: ChargeStore = {
      insert: inner.insert,
      get: inner.get,
      markPaid: inner.markPaid,
      markDisputed: inner.markDisputed,
      markRefunded: inner.markRefunded,
      consume: inner.consume,
      recordWebhookEvent: inner.recordWebhookEvent,
      forgetWebhookEvent: inner.forgetWebhookEvent,
    }
    const make = () =>
      createFacilitator({
        provider: createMockPixProvider(),
        store: plain,
        merchants: MERCHANTS,
        credit: {},
      })
    expect(make).toThrow(Px402Error)
    expect(make).toThrow("facilitator: credit needs a store with a credit ledger")
  })

  test("non-positive credit settings throw", () => {
    for (const credit of [{ ttlSeconds: 0 }, { proofWindowSeconds: -1 }, { ttlSeconds: 1.5 }]) {
      expect(() =>
        createFacilitator({
          provider: createMockPixProvider(),
          store: memoryStore(),
          merchants: MERCHANTS,
          credit,
        }),
      ).toThrow(Px402Error)
    }
  })

  test("PX402_CREDIT turns credit on in the config", () => {
    const env = { PX402_MERCHANT_TOKEN: "tok" }
    expect(loadConfig(env).credit).toBe(false)
    expect(loadConfig({ ...env, PX402_CREDIT: "0" }).credit).toBe(false)
    expect(loadConfig({ ...env, PX402_CREDIT: "1" }).credit).toBe(true)
    expect(() => loadConfig({ ...env, PX402_CREDIT: "yes" })).toThrow("PX402_CREDIT must be 1 or 0")
  })
})

for (const [storeName, makeStore] of backends) {
  describe(`facilitator credit (${storeName})`, () => {
    test("/supported lists the credit kind after exact", async () => {
      const f = setup(makeStore)
      const body = (await (await f.app.request("/supported")).json()) as SupportedResponse
      expect(body.kinds[1]).toEqual({
        x402Version: 2,
        scheme: "credit",
        network: "pix:br",
        extra: { paymentFlow: "upfront", proofWindowSeconds: 60 },
      })
      expect(body.kinds).toHaveLength(2)
    })

    test("deposit then voucher: receipts, balances and the statement", async () => {
      const f = setup(makeStore)
      const { buyer, deposit, first, creditId } = await f.funded()
      expect(Object.keys(first)).toEqual([
        "success",
        "transaction",
        "network",
        "amount",
        "extensions",
      ])
      expect(first.transaction).toMatch(/^dbt_[0-9a-f]{32}$/)
      expect(first.amount).toBe("50")
      expect(first.extensions).toEqual({
        credit: {
          info: {
            creditId,
            balance: "2000",
            expiresAt: new Date(T0 + 2_592_000_000).toISOString(),
            deposit: { chargeId: deposit.extra.chargeId, amount: "2050" },
          },
        },
      })
      const charge = await f.store.get(deposit.extra.chargeId)
      expect(charge?.consumedKey).toBe(`credit:${creditId}`)

      f.advance(1000)
      const voucher = await f.settle(await f.request(buyer, { price: "5" }))
      expect(voucher.status).toBe(200)
      expect(voucher.json.amount).toBe("5")
      expect(info(voucher.json)).toEqual({
        creditId,
        balance: "1995",
        expiresAt: new Date(T0 + 2_592_000_000).toISOString(),
      })

      const st = await f.statement(creditId)
      expect(st.status).toBe(200)
      expect(st.json).toMatchObject({ creditId, balance: "1995", frozen: false })
      expect(st.json.entries.map((e) => [e.kind, e.amount, e.balanceAfter])).toEqual([
        ["deposit", "2050", "2050"],
        ["debit", "-50", "2000"],
        ["debit", "-5", "1995"],
      ])
      expect(st.json.entries[2]?.id).toBe(voucher.json.transaction)
      expect(st.json.entries[0]?.ref).toBe(deposit.extra.chargeId)
    })

    test("I1: 100 concurrent calls of 50 on a balance of 2000 → exactly 40", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded("2050")
      const bodies = await Promise.all(Array.from({ length: 100 }, () => f.request(buyer)))
      const results = await Promise.all(bodies.map((b) => f.settle(b)))
      expect(results.filter((r) => r.json.success)).toHaveLength(40)
      expect(results.filter((r) => r.json.errorReason === "credit_insufficient")).toHaveLength(60)
      const st = await f.statement(creditId)
      expect(st.json.balance).toBe("0")
      expect(st.json.entries.reduce((sum, e) => sum + Number(e.amount), 0)).toBe(0)
      const refused = results.find((r) => !r.json.success)
      expect(info(refused?.json ?? { success: false, transaction: "", network: "" })?.balance).toBe(
        "0",
      )
    })

    test("I3: one charge ×10 concurrently with the same key → 1 deposit entry", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const deposit = await f.depositCharge("2000")
      const bodies = await Promise.all(
        Array.from({ length: 10 }, () => f.request(buyer, { deposit, price: "5" })),
      )
      const results = await Promise.all(bodies.map((b) => f.settle(b)))
      expect(results.every((r) => r.json.success)).toBe(true)
      expect(results.every((r) => info(r.json)?.deposit?.amount === "2000")).toBe(true)
      const st = await f.statement(await creditIdFor("loja1", buyer.publicKey))
      expect(st.json.entries.filter((e) => e.kind === "deposit")).toHaveLength(1)
      expect(st.json.balance).toBe("1950")
    })

    test("I3: the same charge under another key is charge_already_consumed", async () => {
      const f = setup(makeStore)
      const { deposit } = await f.funded()
      const thief = await generateCreditKey()
      const res = await f.settle(await f.request(thief, { deposit }))
      expect(res.json).toEqual({
        success: false,
        errorReason: "charge_already_consumed",
        transaction: "",
        network: "pix:br",
      })
      expect((await f.statement(await creditIdFor("loja1", thief.publicKey))).status).toBe(404)
    })

    test("I3: a redelivered PAID webhook leaves the ledger unchanged", async () => {
      const f = setup(makeStore)
      const { deposit, creditId } = await f.funded()
      const before = await f.statement(creditId)
      for (const envelopeId of ["evt-1", "evt-1", "evt-2"]) {
        const webhook = await f.mock.webhookRequest("paid", deposit.extra.chargeId, { envelopeId })
        expect((await f.app.fetch(webhook)).status).toBe(200)
      }
      expect(await f.statement(creditId)).toEqual(before)
    })

    test("I3: per-call /settle after a deposit, and a deposit after /settle", async () => {
      const f = setup(makeStore)
      const { deposit } = await f.funded()
      const exact = (req: PixPaymentRequirements) => ({
        x402Version: 2,
        paymentPayload: {
          x402Version: 2,
          accepted: req,
          payload: { chargeId: req.extra.chargeId },
        },
        paymentRequirements: req,
      })
      for (const key of [undefined, "some-key", crypto.randomUUID()]) {
        const headers: Record<string, string> = key ? { "idempotency-key": key } : {}
        const res = await f.post("/settle", exact(deposit), "tok-loja1", headers)
        const body = (await res.json()) as SettlementResponse
        expect(body.success).toBe(false)
        expect(body.errorReason).toBe("charge_already_consumed")
      }
      // The consumed key of a deposit cannot be sent as an Idempotency-Key at all.
      const creditKey = (await f.store.get(deposit.extra.chargeId))?.consumedKey ?? ""
      const res = await f.post("/settle", exact(deposit), "tok-loja1", {
        "idempotency-key": creditKey,
      })
      expect(res.status).toBe(400)

      const perCall = await f.depositCharge("2000")
      const settled = await f.post("/settle", exact(perCall), "tok-loja1", {
        "idempotency-key": "k1",
      })
      expect(((await settled.json()) as SettlementResponse).success).toBe(true)
      const buyer = await generateCreditKey()
      const late = await f.settle(await f.request(buyer, { deposit: perCall }))
      expect(late.json.errorReason).toBe("charge_already_consumed")
    })

    test("I4: a lost response retried with the same key returns the same transaction", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const body = await f.request(buyer)
      const a = await f.settle(body, "idem-1")
      const b = await f.settle(body, "idem-1")
      expect(b.json).toEqual(a.json)
      const st = await f.statement(creditId)
      expect(st.json.entries.filter((e) => e.kind === "debit")).toHaveLength(2)
      expect((await f.settle(body, "idem-2")).json.errorReason).toBe("credit_proof_replayed")
    })

    test("I4: a deposit retried with the same key replays the deposit and the debit", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const deposit = await f.depositCharge()
      const body = await f.request(buyer, { deposit })
      const a = await f.settle(body, "idem-1")
      const b = await f.settle(body, "idem-1")
      expect(b.json).toEqual(a.json)
      expect(info(b.json)?.deposit?.chargeId).toBe(deposit.extra.chargeId)
    })

    test("I4: a proof refused as insufficient cannot be replayed after a top-up", async () => {
      const f = setup(makeStore)
      const { buyer } = await f.funded("100")
      const refusedBody = await f.request(buyer, { price: "60" })
      expect((await f.settle(refusedBody)).json.errorReason).toBe("credit_insufficient")
      const topUp = await f.depositCharge("2000")
      expect((await f.settle(await f.request(buyer, { deposit: topUp }))).json.success).toBe(true)
      expect((await f.settle(refusedBody)).json.errorReason).toBe("credit_proof_replayed")
    })

    test("preRefusal: a settlement_pending deposit proof cannot be replayed after the Pix lands", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const deposit = await f.depositCharge("2000", "tok-loja1", false)
      const body = await f.request(buyer, { deposit })
      const pending = await f.settle(body, "idem-1")
      expect(pending.json).toEqual({
        success: false,
        errorReason: "settlement_pending",
        transaction: "",
        network: "pix:br",
      })
      await f.mock.simulatePayment(deposit.extra.chargeId)
      expect((await f.settle(body, "idem-2")).json.errorReason).toBe("credit_proof_replayed")
      // A retry of the same request gets the stored answer.
      expect((await f.settle(body, "idem-1")).json.errorReason).toBe("settlement_pending")
      expect((await f.store.get(deposit.extra.chargeId))?.consumedAt).toBeNull()
      // A fresh proof for the same deposit goes through.
      const fresh = await f.settle(await f.request(buyer, { deposit }))
      expect(fresh.json.success).toBe(true)
      expect(info(fresh.json)?.balance).toBe("1950")
    })

    test("deposit charge refusals from runChecks: expired, unknown, wrong resource", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const unpaid = await f.depositCharge("2000", "tok-loja1", false)
      f.advance(301_000)
      expect((await f.settle(await f.request(buyer, { deposit: unpaid }))).json.errorReason).toBe(
        "charge_expired",
      )
      const paid = await f.depositCharge("2000")
      const unknown = structuredClone(paid)
      unknown.extra.chargeId = "pix_char_nope"
      expect((await f.settle(await f.request(buyer, { deposit: unknown }))).json.errorReason).toBe(
        "charge_not_found",
      )
      const elsewhere = structuredClone(paid)
      elsewhere.extra.resourceUrl = `${ORIGIN}/other`
      expect(
        (await f.settle(await f.request(buyer, { deposit: elsewhere }))).json.errorReason,
      ).toBe("resource_mismatch")
      expect((await f.store.get(paid.extra.chargeId))?.consumedAt).toBeNull()
    })

    test("I7: the victim's key with an attacker's signature is credit_proof_invalid", async () => {
      const f = setup(makeStore)
      const { buyer: victim, creditId } = await f.funded()
      const attacker = await generateCreditKey()
      const body = await f.request(attacker)
      body.paymentPayload.payload.publicKey = victim.publicKey
      const res = await f.settle(body)
      expect(res.json).toEqual({
        success: false,
        errorReason: "credit_proof_invalid",
        transaction: "",
        network: "pix:br",
      })
      expect((await f.statement(creditId)).json.balance).toBe("2000")
    })

    test("I7: every signed field is covered", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const deposit = await f.depositCharge("2000")
      const ts = Math.floor(f.now() / 1000)
      const cases: [string, ProofOptions][] = [
        ["method", { signed: { method: "POST" } }],
        ["path", { signed: { url: `${ORIGIN}/outra?ativo=PETR4` } }],
        ["query", { signed: { url: `${ORIGIN}/cotacao?ativo=VALE3` } }],
        ["payTo", { signed: { payTo: "loja2" } }],
        ["maxAmount", { signed: { maxAmount: "101" } }],
        ["chargeId", { deposit, signed: { chargeId: "pix_char_other" } }],
        ["timestamp", { signed: { timestamp: ts - 1 } }],
        ["nonce", { signed: { nonce: randomNonce() } }],
        ["voucher signed as a deposit", { signed: { chargeId: deposit.extra.chargeId } }],
      ]
      for (const [name, options] of cases) {
        const res = await f.settle(await f.request(buyer, options))
        expect([name, res.json.errorReason]).toEqual([name, "credit_proof_invalid"])
      }
      expect((await f.statement(creditId)).json.entries).toHaveLength(2)
      expect((await f.store.get(deposit.extra.chargeId))?.consumedAt).toBeNull()
    })

    test("I7: a proof for GET /a is invalid for POST /a and GET /b", async () => {
      const f = setup(makeStore)
      const { buyer } = await f.funded()
      const signedFor = { method: "GET", url: `${ORIGIN}/a` }
      const post = await f.request(buyer, { method: "POST", url: `${ORIGIN}/a`, signed: signedFor })
      const other = await f.request(buyer, { url: `${ORIGIN}/b`, signed: signedFor })
      expect((await f.settle(post)).json.errorReason).toBe("credit_proof_invalid")
      expect((await f.settle(other)).json.errorReason).toBe("credit_proof_invalid")
      expect((await f.settle(await f.request(buyer, signedFor))).json.success).toBe(true)
    })

    test("I7: malformed payloads are 400 invalid_payload and burn nothing", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const good = await f.request(buyer)
      const mutate = (fn: (payload: Record<string, unknown>) => void) => {
        const body = structuredClone(good)
        fn(body.paymentPayload.payload as unknown as Record<string, unknown>)
        return body
      }
      const cases: [string, unknown][] = [
        ["42-char key", mutate((p) => (p.publicKey = buyer.publicKey.slice(1)))],
        ["85-char signature", mutate((p) => (p.signature = String(p.signature).slice(1)))],
        ["bad base64", mutate((p) => (p.publicKey = `${buyer.publicKey.slice(0, 42)}=`))],
        ["unknown type", mutate((p) => (p.type = "coupon"))],
        ["extra payload key", mutate((p) => (p.extra = 1))],
        ["21-char nonce", mutate((p) => (p.nonce = "a".repeat(21)))],
        ["float timestamp", mutate((p) => (p.timestamp = 1.5))],
        ["lowercase method", { ...structuredClone(good), method: "get" }],
        ["no paymentRequirements", { ...structuredClone(good), paymentRequirements: undefined }],
        ["not an object", [1, 2, 3]],
      ]
      for (const [name, body] of cases) {
        const res = await f.settle(body)
        expect([name, res.status, res.json.errorReason]).toEqual([name, 400, "invalid_payload"])
      }
      const notJson = await f.settle("{not json")
      expect([notJson.status, notJson.json.errorReason]).toEqual([400, "invalid_payload"])
      expect((await f.statement(creditId)).json.entries).toHaveLength(2)
      // The good proof's nonce was not burned by any of the above.
      expect((await f.settle(good)).json.success).toBe(true)
    })

    test("headers, auth, versions and body size", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const body = await f.request(buyer)
      for (const key of [null, "", "has space", "a:b", "x".repeat(129)]) {
        const res = await f.settle(body, key)
        expect([key, res.status, res.json]).toEqual([
          key,
          400,
          { success: false, errorReason: "invalid_request", transaction: "", network: "pix:br" },
        ])
      }
      expect((await f.settle(body, "k", "bad-token")).status).toBe(401)
      expect((await f.settle({ ...body, x402Version: 1 })).json).toEqual({
        success: false,
        errorReason: "invalid_x402_version",
        transaction: "",
        network: "pix:br",
      })
      const v1 = structuredClone(body) as unknown as { paymentPayload: { x402Version: number } }
      v1.paymentPayload.x402Version = 1
      const res = await f.settle(v1)
      expect([res.status, res.json.errorReason]).toEqual([200, "invalid_x402_version"])
      const big = await f.post("/credit/settle", "x".repeat(70_000), "tok-loja1", {
        "idempotency-key": "k",
      })
      expect(big.status).toBe(413)
      expect((await f.post("/credit/reverse", "x".repeat(70_000))).status).toBe(413)
      expect((await f.post("/credit/reverse", {}, "bad-token")).status).toBe(401)
      expect((await f.statement(`cr_${"A".repeat(43)}`, "bad-token")).status).toBe(401)
    })

    test("payee and deposit consistency", async () => {
      const f = setup(makeStore)
      const { buyer } = await f.funded()
      const deposit = await f.depositCharge("2000")
      const wrongAccepted = await f.request(buyer)
      wrongAccepted.paymentPayload.accepted.payTo = "someone"
      const cases: [string, unknown, string][] = [
        [
          "payTo of another merchant",
          await f.request(buyer, { payTo: "loja2" }),
          "pay_to_mismatch",
        ],
        ["accepted payTo differs", wrongAccepted, "pay_to_mismatch"],
      ]
      const voucherWithDeposit = await f.request(buyer)
      voucherWithDeposit.paymentRequirements.extra.deposit = deposit
      cases.push(["voucher with a deposit", voucherWithDeposit, "requirements_mismatch"])
      const depositWithout = await f.request(buyer, { deposit })
      delete depositWithout.paymentRequirements.extra.deposit
      cases.push(["deposit without requirements", depositWithout, "requirements_mismatch"])
      const noAccepted = await f.request(buyer, { deposit })
      delete noAccepted.paymentPayload.accepted.extra.deposit
      cases.push(["deposit without accepted deposit", noAccepted, "requirements_mismatch"])
      const otherCharge = await f.request(buyer, { deposit })
      const other = await f.depositCharge("2000")
      otherCharge.paymentRequirements.extra.deposit = other
      cases.push(["chargeId differs", otherCharge, "requirements_mismatch"])
      for (const [name, body, reason] of cases) {
        expect([name, (await f.settle(body)).json.errorReason]).toEqual([name, reason])
      }
      expect((await f.store.get(deposit.extra.chargeId))?.consumedAt).toBeNull()
      expect((await f.store.get(other.extra.chargeId))?.consumedAt).toBeNull()
    })

    test("I13: a price above the signed maxAmount is amount_mismatch and writes nothing", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const body = await f.request(buyer, { price: "101", maxAmount: "100" })
      expect((await f.settle(body)).json.errorReason).toBe("amount_mismatch")
      expect((await f.statement(creditId)).json.entries).toHaveLength(2)
      // Not burned either: steps 1 to 7 write nothing.
      body.paymentRequirements.amount = "100"
      expect((await f.settle(body)).json.success).toBe(true)
    })

    test("I7: an unknown key is credit_not_found without credit info", async () => {
      const f = setup(makeStore)
      const stranger = await generateCreditKey()
      expect((await f.settle(await f.request(stranger))).json).toEqual({
        success: false,
        errorReason: "credit_not_found",
        transaction: "",
        network: "pix:br",
      })
    })

    test("I8: proof timestamps outside ±60 s are credit_proof_expired", async () => {
      const f = setup(makeStore)
      const { buyer } = await f.funded()
      const ts = Math.floor(f.now() / 1000)
      for (const timestamp of [ts - 61, ts + 61]) {
        const res = await f.settle(await f.request(buyer, { timestamp }))
        expect(res.json.errorReason).toBe("credit_proof_expired")
      }
      expect((await f.settle(await f.request(buyer, { timestamp: ts - 59 }))).json.success).toBe(
        true,
      )
      expect((await f.settle(await f.request(buyer, { timestamp: ts + 59 }))).json.success).toBe(
        true,
      )
    })

    test("I8: a custom proof window", async () => {
      const f = setup(makeStore, { proofWindowSeconds: 10 })
      const { buyer } = await f.funded()
      const ts = Math.floor(f.now() / 1000)
      expect(
        (await f.settle(await f.request(buyer, { timestamp: ts - 11 }))).json.errorReason,
      ).toBe("credit_proof_expired")
    })

    test("I9: after window + 300 s the old proof is still refused by the window", async () => {
      const f = setup(makeStore)
      const { buyer } = await f.funded()
      const body = await f.request(buyer)
      expect((await f.settle(body, "idem-1")).json.success).toBe(true)
      f.advance(361_000)
      // Prunes the old rows.
      await f.settle(await f.request(buyer))
      expect((await f.settle(body, "idem-2")).json.errorReason).toBe("credit_proof_expired")
      expect((await f.settle(body, "idem-1")).json.errorReason).toBe("credit_proof_expired")
    })

    for (const flag of ["dispute", "refund"] as const) {
      test(`I10: a ${flag} via webhook freezes the credit`, async () => {
        const f = setup(makeStore)
        f.mock.setWebhookSink((request) => Promise.resolve(f.app.fetch(request)))
        const { buyer, deposit, creditId } = await f.funded()
        if (flag === "dispute") await f.mock.simulateDispute(deposit.extra.chargeId)
        else await f.mock.simulateRefund(deposit.extra.chargeId)
        const res = await f.settle(await f.request(buyer))
        expect(res.json.errorReason).toBe("credit_frozen")
        expect(info(res.json)?.balance).toBe("2000")
        expect((await f.statement(creditId)).json.frozen).toBe(true)

        // A top-up into the frozen credit is refused before consuming.
        const topUp = await f.depositCharge("2000")
        const refused = await f.settle(await f.request(buyer, { deposit: topUp }))
        expect(refused.json.errorReason).toBe("credit_frozen")
        expect((await f.store.get(topUp.extra.chargeId))?.consumedAt).toBeNull()
        // The same charge then works under a new key.
        const fresh = await generateCreditKey()
        const ok = await f.settle(await f.request(fresh, { deposit: topUp }))
        expect(ok.json.success).toBe(true)
        expect(info(ok.json)?.balance).toBe("1950")
      })
    }

    test("I11: expired at lastDeposit + ttl; a deposit revives and extends", async () => {
      const ttlSeconds = 3600
      const f = setup(makeStore, { ttlSeconds })
      const { buyer, first, creditId } = await f.funded()
      expect(info(first)?.expiresAt).toBe(new Date(T0 + ttlSeconds * 1000).toISOString())
      f.advance(ttlSeconds * 1000 - 1000)
      expect((await f.settle(await f.request(buyer))).json.success).toBe(true)
      f.advance(1000)
      const expired = await f.settle(await f.request(buyer))
      expect(expired.json.errorReason).toBe("credit_expired")
      expect(info(expired.json)).toEqual({
        creditId,
        balance: "1950",
        expiresAt: new Date(T0 + ttlSeconds * 1000).toISOString(),
      })
      const topUp = await f.depositCharge("2000")
      const revived = await f.settle(await f.request(buyer, { deposit: topUp }))
      expect(info(revived.json)?.balance).toBe("3900")
      expect(info(revived.json)?.expiresAt).toBe(
        new Date(f.now() + ttlSeconds * 1000).toISOString(),
      )
      const st = await f.statement(creditId)
      expect(st.json.expiresAt).toBe(new Date(f.now() + ttlSeconds * 1000).toISOString())
    })

    test("I12: one seller only", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const atB = await f.settle(await f.request(buyer, { payTo: "loja2" }), undefined, "tok-loja2")
      expect(atB.json).toEqual({
        success: false,
        errorReason: "credit_not_found",
        transaction: "",
        network: "pix:br",
      })
      const creditIdB = await creditIdFor("loja2", buyer.publicKey)
      expect(creditIdB).not.toBe(creditId)
      const aPayToAtB = await f.settle(await f.request(buyer), undefined, "tok-loja2")
      expect(aPayToAtB.json.errorReason).toBe("pay_to_mismatch")
      const st = await f.statement(creditId, "tok-loja2")
      expect([st.status, st.json]).toEqual([404, { error: "credit_not_found" } as never])
      // B cannot reverse A's debits either.
      const body = await f.request(buyer)
      expect((await f.settle(body)).json.success).toBe(true)
      const { publicKey, nonce, timestamp } = body.paymentPayload.payload
      const rev = await f.reverse({ x402Version: 2, publicKey, nonce, timestamp }, "tok-loja2")
      expect(rev.json).toEqual({ reversed: false })
      expect((await f.statement(creditId)).json.balance).toBe("1950")
      // A B deposit charge cannot be deposited at A.
      const chargeB = await f.depositCharge("2000", "tok-loja2")
      const cross = await f.settle(await f.request(buyer, { deposit: chargeB }))
      expect(cross.json.errorReason).toBe("merchant_mismatch")
    })

    test("reverse: restores the debit, repeats return the same transaction", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const body = await f.request(buyer)
      expect((await f.settle(body, "k-1")).json.success).toBe(true)
      const { publicKey, nonce, timestamp } = body.paymentPayload.payload
      const reverseBody = { x402Version: 2, publicKey, nonce, timestamp }
      const a = await f.reverse(reverseBody, "tok-loja1", "k-1")
      expect(a.status).toBe(200)
      expect(a.json.reversed).toBe(true)
      expect(a.json.transaction).toMatch(/^rev_[0-9a-f]{32}$/)
      expect(a.json.balance).toBe("2000")
      const b = await f.reverse(reverseBody, "tok-loja1", "k-1")
      expect(b.json).toEqual(a.json)
      const st = await f.statement(creditId)
      expect(st.json.entries.map((e) => e.kind)).toEqual(["deposit", "debit", "debit", "reversal"])
      expect(st.json.entries[3]?.amount).toBe("50")
    })

    test("reverse before a late settle: the settle is credit_proof_replayed and writes nothing", async () => {
      const f = setup(makeStore)
      const { buyer, creditId } = await f.funded()
      const body = await f.request(buyer)
      const { publicKey, nonce, timestamp } = body.paymentPayload.payload
      expect((await f.reverse({ x402Version: 2, publicKey, nonce, timestamp })).json).toEqual({
        reversed: false,
      })
      expect((await f.settle(body)).json.errorReason).toBe("credit_proof_replayed")
      expect((await f.statement(creditId)).json.entries).toHaveLength(2)
    })

    test("reverse rejects malformed bodies", async () => {
      const f = setup(makeStore)
      const buyer = await generateCreditKey()
      const good = {
        x402Version: 2,
        publicKey: buyer.publicKey,
        nonce: randomNonce(),
        timestamp: 1,
      }
      for (const body of [
        "{nope",
        { ...good, x402Version: 1 },
        { ...good, extra: true },
        { ...good, nonce: "short" },
        { ...good, publicKey: "x" },
        { ...good, timestamp: 0 },
      ]) {
        const res = await f.reverse(body)
        expect([res.status, res.json]).toEqual([400, { error: "invalid_payload" } as never])
      }
      for (const key of [null, "", "bad key", "k".repeat(129)]) {
        const res = await f.reverse(good, "tok-loja1", key)
        expect([res.status, res.json]).toEqual([400, { error: "invalid_request" } as never])
      }
    })

    test("GET /credit/:id: unknown or malformed ids are 404 credit_not_found", async () => {
      const f = setup(makeStore)
      for (const id of [`cr_${"A".repeat(43)}`, "nope", `cr_${"A".repeat(44)}`]) {
        const res = await f.statement(id)
        expect([res.status, res.json]).toEqual([404, { error: "credit_not_found" } as never])
      }
    })
  })
}
