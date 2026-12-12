import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { bunSqliteStore } from "@p-x402/facilitator/stores/bun-sqlite"
import { createMockPixProvider } from "@p-x402/psp"
import { createDemoWeb } from "../src/app"
import { readConfig } from "../src/config"
import { ADMIN, count, has, ORIGIN, openEvents, type SseMessage, sessionId, setup } from "./helpers"

const record = (value: unknown) => (value ?? {}) as Record<string, unknown>

const credit = { credit: true, creditCallIntervalMs: 0 } as const
const fim = has("credito.fim")
const endOf = (all: SseMessage[]) => all.find((m) => m.event === "credito.fim")?.data
const creditEvents = (all: SseMessage[]) => all.filter((m) => m.event.startsWith("credito."))

describe("switch off (default)", () => {
  test("no credit routes, no credit fields, no facilitator credit endpoints", async () => {
    const { demo, fetch, post } = setup()
    const sid = sessionId()
    for (const path of ["/api/credito", "/api/credito/aprovar", "/api/credito/recusar"]) {
      expect((await post(path, sid, { recarga: "auto" })).status).toBe(404)
    }
    const state = (await (
      await fetch(new Request(`${ORIGIN}/api/estado?sessao=${sid}`))
    ).json()) as Record<string, unknown>
    expect(Object.keys(state).sort()).toEqual(
      [
        "compras",
        "gasto",
        "limites",
        "merchant",
        "politica",
        "provider",
        "resource",
        "saldoInicialPagador",
        "saldos",
        "sessao",
        "time",
      ].sort(),
    )
    const settle = await demo.facilitatorFetch(
      new Request("http://facilitator.interno/credit/settle", { method: "POST", body: "{}" }),
    )
    expect(settle.status).toBe(404)
  })

  test("DEMO_CREDIT is off unless set to on", () => {
    expect(readConfig({}).credit).toBe(false)
    expect(readConfig({ DEMO_CREDIT: "off" }).credit).toBe(false)
    expect(readConfig({ DEMO_CREDIT: "on" }).credit).toBe(true)
    expect(readConfig({ DEMO_CREDIT: " ON " }).credit).toBe(true)
    expect(() => readConfig({ DEMO_CREDIT: "1" })).toThrow("DEMO_CREDIT")
    expect(readConfig({}).creditRunsPerIpPerHour).toBe(10)
  })
})

describe("credit run, automatic top-up", () => {
  test("deposits R$ 5,00 at a time up to the limit, then stops and says why", async () => {
    const { fetch, post, mock } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    const first = (await events.until(has("estado")))[0]?.data
    expect(first?.credito).toMatchObject({ preco: 5, deposito: 500, limiteMaximo: 5000 })

    const started = await post("/api/credito", sid, { recarga: "auto", limite: 1500 })
    expect(started.status).toBe(202)
    const all = await events.until(fim, 15_000)
    const end = endOf(all)
    expect(end).toMatchObject({
      status: "limite",
      recarga: "auto",
      limite: 1500,
      chamadas: 300,
      depositos: 3,
      depositado: 1500,
      debitado: 1500,
      saldo: 0,
      // three paid deposits and the top-up offer the limit refused
      cobrancas: 4,
      extrato: { depositos: 3, depositado: 1500, debitos: 300, debitado: 1500, saldo: 0 },
    })
    expect(end?.erro).toBeUndefined()

    // Every receipt is one call, debited 5, balance falling from what the facilitator says.
    const receipts = all.filter((m) => m.event === "credito.recibo").map((m) => m.data)
    expect(receipts).toHaveLength(300)
    expect(receipts.every((r) => r.debitado === "5")).toBe(true)
    expect(receipts[0]).toMatchObject({ n: 1, saldo: "495", deposito: "500" })
    // Each receipt carries the quote GET /consulta answered with, for the page's scripted chat.
    expect(receipts.every((r) => record(r.cotacao).ativo === "PETR4")).toBe(true)
    expect(receipts.every((r) => /^\d+\.\d{2}$/.test(String(record(r.cotacao).preco)))).toBe(true)
    expect(receipts[99]).toMatchObject({ n: 100, saldo: "0" })
    expect(receipts[100]).toMatchObject({ n: 101, saldo: "495", deposito: "500" })

    // 402s: the opening offer, two top-ups, the refused one.
    const offers = all.filter((m) => m.event === "credito.oferta").map((m) => m.data)
    expect(offers.map((o) => o.motivo)).toEqual([
      "payment_required",
      "credit_insufficient",
      "credit_insufficient",
      "credit_insufficient",
    ])
    expect(offers.map((o) => o.cabeNoLimite)).toEqual([true, true, true, false])
    // Every Pix is labelled simulated and confirmed by the PSP.
    const sent = all.filter((m) => m.event === "credito.pix_enviado")
    expect(sent).toHaveLength(3)
    expect(sent.every((m) => m.data.simulado === true)).toBe(true)
    expect(all.filter((m) => m.event === "credito.pix_confirmado")).toHaveLength(3)
    expect(mock.calls.createCharge).toBe(4)

    // A few decoded exchanges, not all 300: the proof on the request and the receipt.
    const shown = all.filter((m) => m.event === "credito.pedido")
    expect(shown.length).toBeGreaterThanOrEqual(3)
    expect(shown.length).toBeLessThanOrEqual(12)
    const voucher = shown.find(
      (m) =>
        (m.data.assinaturaDecodificada as { payload: { type: string } }).payload.type === "voucher",
    )
    expect(voucher).toBeDefined()
    const receipt = all.find((m) => m.event === "credito.resposta" && m.data.status === 200)
    expect(receipt?.data.liquidacaoDecodificada).toMatchObject({
      success: true,
      amount: "5",
      extensions: { credit: { info: { balance: expect.any(String) } } },
    })

    // The deposits moved the session's fictitious balances once each.
    const balances = all.filter((m) => m.event === "saldos").at(-1)?.data
    expect(balances).toMatchObject({ saldos: { pagador: 10_000 - 1500, recebedor: 1500 } })
    await events.close()
  })

  test("a limit is a whole number of R$ 5,00 deposits up to R$ 50,00", async () => {
    const { post } = setup(credit)
    const sid = sessionId()
    for (const limite of [0, 499, 501, 5500, "500", 1.5]) {
      const response = await post("/api/credito", sid, { recarga: "auto", limite })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ erro: "limite_invalido" })
    }
    expect((await post("/api/credito", sid, { recarga: "x" })).status).toBe(400)
  })
})

describe("credit run, approval mode", () => {
  test("waits for each top-up click; not approving ends the run cleanly", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    expect((await post("/api/credito/aprovar", sid)).status).toBe(409)
    expect((await post("/api/credito", sid, { recarga: "aprovar" })).status).toBe(202)
    // One credit run per session.
    const again = await post("/api/credito", sid, { recarga: "auto" })
    expect(again.status).toBe(409)
    expect(await again.json()).toEqual({ erro: "credito_em_andamento" })

    await events.until(has("credito.aguardando"), 10_000)
    const paused = events.messages.filter((m) => m.event === "credito.recibo")
    expect(paused).toHaveLength(100)
    expect(paused.at(-1)?.data.saldo).toBe("0")
    expect((await post("/api/credito/aprovar", sid)).status).toBe(202)
    await events.until(count("credito.aguardando", 2), 10_000)
    expect(events.messages.filter((m) => m.event === "credito.recibo")).toHaveLength(200)

    expect((await post("/api/credito/recusar", sid)).status).toBe(202)
    const end = endOf(await events.until(fim))
    expect(end).toMatchObject({
      status: "recusada",
      recarga: "aprovar",
      chamadas: 200,
      depositos: 2,
      depositado: 1000,
      saldo: 0,
      extrato: { depositos: 2, debitos: 200, saldo: 0 },
    })
    // The slot is free again.
    expect((await post("/api/credito", sid, { recarga: "aprovar" })).status).toBe(202)
    await events.close()
  })

  test("an unanswered approval times out and frees the slot", async () => {
    const { fetch, post, demo } = setup({ ...credit, creditApprovalTimeoutMs: 50 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "aprovar" })
    const end = endOf(await events.until(fim, 10_000))
    expect(end).toMatchObject({ status: "expirada", chamadas: 100, depositos: 1 })
    expect(demo.agent.stats().runs).toBe(0)
    await events.close()
  })

  test("a paused run ends when the page's event stream goes away", async () => {
    const { demo, fetch, post } = setup({ ...credit, disconnectGraceMs: 20 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "aprovar" })
    await events.until(has("credito.aguardando"), 10_000)
    await events.close()
    const deadline = Date.now() + 2000
    while (demo.agent.stats().runs > 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(demo.agent.stats().runs).toBe(0)
  })
})

describe("isolation between visitors", () => {
  test("one session never sees, approves or stops another's credit run", async () => {
    const { fetch, post } = setup(credit)
    const a = sessionId()
    const b = sessionId()
    const eventsA = await openEvents(fetch, a)
    const eventsB = await openEvents(fetch, b)
    await eventsA.until(has("estado"))
    await eventsB.until(has("estado"))
    await post("/api/credito", a, { recarga: "aprovar" })
    await eventsA.until(has("credito.aguardando"), 10_000)

    expect((await post("/api/credito/aprovar", b)).status).toBe(409)
    expect((await post("/api/credito/recusar", b)).status).toBe(409)
    expect((await post("/api/credito/parar", b)).status).toBe(409)
    const stateB = (await (
      await fetch(new Request(`${ORIGIN}/api/estado?sessao=${b}`))
    ).json()) as { credito: { execucao: unknown }; saldos: unknown }
    expect(stateB.credito.execucao).toBeNull()
    expect(stateB.saldos).toEqual({ pagador: 10_000, recebedor: 0 })

    // B runs its own credit: a separate key, so a separate credit at the seller.
    await post("/api/credito", b, { recarga: "auto", limite: 500 })
    const endB = endOf(await eventsB.until(fim, 10_000))
    expect(endB).toMatchObject({ status: "limite", chamadas: 100, depositos: 1 })
    expect(creditEvents(eventsB.messages).every((m) => m.data.runId === endB?.runId)).toBe(true)

    await post("/api/credito/recusar", a)
    const endA = endOf(await eventsA.until(fim))
    expect(endA?.runId).toBeDefined()
    // Neither stream carried the other's run.
    expect(creditEvents(eventsA.messages).every((m) => m.data.runId === endA?.runId)).toBe(true)
    const recibosA = eventsA.messages.filter((m) => m.event === "credito.recibo")
    const recibosB = eventsB.messages.filter((m) => m.event === "credito.recibo")
    expect(recibosA).toHaveLength(100)
    expect(recibosB).toHaveLength(100)
    await eventsA.close()
    await eventsB.close()
  })
})

describe("limits and resets", () => {
  test("credit runs count against the shared run cap and their own per-IP cap", async () => {
    const { fetch, post } = setup({ ...credit, creditRunsPerIpPerHour: 1 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 500 })
    await events.until(fim, 10_000)
    const second = await post("/api/credito", sid, { recarga: "auto", limite: 500 })
    expect(second.status).toBe(429)
    expect(await second.json()).toEqual({ erro: "limite_por_hora" })
    // Another visitor behind another IP is not affected.
    const other = await post(
      "/api/credito",
      sessionId(),
      { recarga: "auto", limite: 500 },
      { "x-forwarded-for": "203.0.113.9" },
    )
    expect([202, 429]).toContain(other.status)
    await events.close()
  })

  test("the shared per-IP run cap also stops credit runs", async () => {
    const { fetch, post } = setup({ ...credit, runsPerIpPerHour: 1 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/compras", sid)
    await events.until(has("compra.fim"))
    expect((await post("/api/credito", sid, { recarga: "auto" })).status).toBe(429)
    await events.close()
  })

  test("a visitor's reset is refused while credit runs, allowed while it waits", async () => {
    const { fetch, post } = setup({ ...credit, creditCallIntervalMs: 5 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "aprovar" })
    await events.until(has("credito.recibo"), 5000)
    expect((await post("/api/sessao/reiniciar", sid)).status).toBe(409)
    await events.until(has("credito.aguardando"), 10_000)
    expect((await post("/api/sessao/reiniciar", sid)).status).toBe(200)
    expect(endOf(await events.until(fim))).toMatchObject({ status: "reiniciada" })
    const state = (await (
      await fetch(new Request(`${ORIGIN}/api/estado?sessao=${sid}`))
    ).json()) as { credito: { execucao: unknown }; saldos: unknown }
    expect(state.credito.execucao).toBeNull()
    expect(state.saldos).toEqual({ pagador: 10_000, recebedor: 0 })
    await events.close()
  })

  test("the admin reset ends a running credit run and clears the session", async () => {
    const { fetch, post } = setup({ ...credit, creditCallIntervalMs: 5, adminSecret: ADMIN })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto" })
    await events.until(has("credito.recibo"), 5000)
    const reset = await post("/api/admin/reset", sid, {}, { authorization: `Bearer ${ADMIN}` })
    expect(reset.status).toBe(200)
    const end = endOf(await events.until(fim, 5000))
    expect(end).toMatchObject({ status: "reiniciada" })
    const saldos = events.messages.filter((m) => m.event === "estado").at(-1)?.data.saldos
    expect(saldos).toEqual({ pagador: 10_000, recebedor: 0 })
    await events.close()
  })

  test("stop ends a running credit run", async () => {
    const { fetch, post } = setup({ ...credit, creditCallIntervalMs: 5 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto" })
    await events.until(has("credito.recibo"), 5000)
    expect((await post("/api/credito/parar", sid)).status).toBe(202)
    const end = endOf(await events.until(fim, 5000))
    expect(end).toMatchObject({ status: "parada" })
    expect(Number(end?.chamadas)).toBeLessThan(100)
    await events.close()
  })

  test("never streams payer data carried by the PSP webhook", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 500 })
    await events.until(fim, 10_000)
    expect(events.raw()).not.toMatch(/taxId|tax_id|cpf|payerName|"payer"/i)
    await events.close()
  })
})

describe("sqlite", () => {
  test("credit works on a SQLite file and on one that existed before", async () => {
    const dir = `${process.env.TMPDIR ?? "/tmp"}/px402-credit-${crypto.randomUUID()}`
    await Bun.write(`${dir}/.keep`, "")
    const path = `${dir}/demo.sqlite`
    // A database as the per-call demo leaves it: only the charges and webhook tables in use.
    const before = setup({ store: bunSqliteStore(path) })
    const sid0 = sessionId()
    const e0 = await openEvents(before.fetch, sid0)
    await e0.until(has("estado"))
    await before.post("/api/compras", sid0)
    await e0.until(has("compra.fim"))
    await e0.close()

    const { fetch, post } = setup({ ...credit, store: bunSqliteStore(path) })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 1000 })
    const end = endOf(await events.until(fim, 15_000))
    expect(end).toMatchObject({
      status: "limite",
      chamadas: 200,
      extrato: { depositos: 2, debitos: 200, saldo: 0 },
    })
    const db = new Database(path, { readonly: true })
    const row = db.query("SELECT COALESCE(SUM(amount), 0) AS s FROM credit_entries").get() as {
      s: number
    }
    expect(row.s).toBe(0)
    db.close()
    await events.close()
  })
})

/** A PSP that confirms a Pix later, as AbacatePay's webhook does. */
function slowPsp(delayMs: number, options: Parameters<typeof setup>[0] = {}) {
  const mock = createMockPixProvider({
    idPrefix: `pix_char_mock_${crypto.randomUUID().slice(0, 8)}_`,
  })
  const provider = {
    ...mock,
    simulatePayment: async (id: string) => {
      setTimeout(() => void mock.simulatePayment(id).catch(() => undefined), delayMs)
    },
  }
  const demo = createDemoWeb({ provider, heartbeatMs: 20, ...credit, ...options })
  mock.setWebhookSink((request) => demo.facilitatorFetch(request))
  const fetch = async (request: Request) => demo.app.fetch(request)
  const post = (path: string, session: string, body: unknown = {}) =>
    fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-px402-sessao": session },
        body: JSON.stringify(body),
      }),
    )
  return { mock, demo, fetch, post }
}

describe("review regressions", () => {
  test("a pending deposit is not a new offer: every paid deposit is credited", async () => {
    const { mock, fetch, post } = slowPsp(150)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 1500 })
    const all = await events.until(fim, 20_000)
    expect(endOf(all)).toMatchObject({
      status: "limite",
      depositos: 3,
      cobrancas: 4,
      extrato: { depositos: 3, depositado: 1500, debitos: 300, saldo: 0 },
    })
    expect(mock.calls.createCharge).toBe(4)
    expect(all.filter((m) => m.event === "credito.oferta")).toHaveLength(4)
    await events.close()
  })

  test("approval mode asks once per top-up even while the Pix is pending", async () => {
    const { fetch, post } = slowPsp(150)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "aprovar" })
    await events.until(has("credito.aguardando"), 10_000)
    await post("/api/credito/aprovar", sid)
    await events.until(count("credito.recibo", 150), 10_000)
    expect(events.messages.filter((m) => m.event === "credito.aguardando")).toHaveLength(1)
    await post("/api/credito/parar", sid)
    const end = endOf(await events.until(fim, 5000))
    expect(end).toMatchObject({ status: "parada", depositos: 2, extrato: { depositos: 2 } })
    await events.close()
  })

  test("a stop after the Pix is sent still credits that deposit, and counters match the ledger", async () => {
    const { fetch, post } = slowPsp(100)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 1000 })
    await events.until(count("credito.pix_enviado", 2), 15_000)
    await post("/api/credito/parar", sid)
    const end = endOf(await events.until(fim, 10_000))
    const statement = end?.extrato as Record<string, number>
    expect(end?.status).toBe("parada")
    expect(statement.depositos).toBe(2)
    expect(end?.depositos).toBe(statement.depositos)
    expect(end?.chamadas).toBe(statement.debitos)
    expect(end?.saldo).toBe(statement.saldo)
    await events.close()
  })

  test("the fictitious bank never goes below zero: R$ 50,00 of credit per session", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 3000 })
    await events.until(fim, 15_000)
    // Only R$ 20,00 left for this session: the next run is capped there.
    await post("/api/credito", sid, { recarga: "auto", limite: 5000 })
    const second = (await events.until(count("credito.fim", 2), 15_000)).filter(
      (m) => m.event === "credito.fim",
    )[1]?.data
    expect(second).toMatchObject({ status: "limite", limite: 2000, depositado: 2000 })
    const refused = await post("/api/credito", sid, { recarga: "auto", limite: 500 })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ erro: "limite_credito_sessao" })
    const saldos = events.messages.filter((m) => m.event === "saldos").at(-1)?.data.saldos
    expect(saldos).toEqual({ pagador: 5000, recebedor: 5000 })
    // A reset gives the session its allowance back.
    expect((await post("/api/sessao/reiniciar", sid)).status).toBe(200)
    expect((await post("/api/credito", sid, { recarga: "aprovar" })).status).toBe(202)
    await events.close()
  })

  test("a refused credit start does not spend the shared per-IP run budget", async () => {
    const { fetch, post } = setup({ ...credit, creditRunsPerIpPerHour: 1, runsPerIpPerHour: 3 })
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "auto", limite: 500 })
    await events.until(fim, 10_000)
    for (let i = 0; i < 3; i++) {
      expect((await post("/api/credito", sid, { recarga: "auto", limite: 500 })).status).toBe(429)
    }
    expect((await post("/api/compras", sid)).status).toBe(202)
    await events.close()
  })

  test("after a reset during an approval pause, the state is clear and a new run starts", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { recarga: "aprovar" })
    await events.until(has("credito.aguardando"), 10_000)
    expect((await post("/api/sessao/reiniciar", sid)).status).toBe(200)
    const pushed = events.messages.filter((m) => m.event === "estado").at(-1)?.data as {
      credito: { execucao: unknown }
    }
    expect(pushed.credito.execucao).toBeNull()
    expect((await post("/api/credito", sid, { recarga: "aprovar" })).status).toBe(202)
    await events.close()
  })
})

describe("ready-made requests (cenario)", () => {
  test("comparar: the first deposit waits for the click, 3 calls, balance left", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    expect((await post("/api/credito", sid, { cenario: "comparar" })).status).toBe(202)
    // Nothing is paid before the visitor's click.
    const waiting = await events.until(has("credito.aguardando"), 10_000)
    expect(waiting.filter((m) => m.event === "credito.pix_enviado")).toHaveLength(0)
    expect(waiting.find((m) => m.event === "credito.oferta")?.data).toMatchObject({
      amount: "500",
    })
    expect((await post("/api/credito/aprovar", sid)).status).toBe(202)
    const all = await events.until(fim, 10_000)
    const quotes = all
      .filter((m) => m.event === "credito.recibo")
      .map((m) => record(m.data.cotacao).ativo)
    expect(quotes).toEqual(["PETR4", "VALE3", "ITUB4"])
    expect(endOf(all)).toMatchObject({
      status: "concluida",
      cenario: "comparar",
      chamadas: 3,
      depositos: 1,
      saldo: 485,
      extrato: { depositos: 1, debitos: 3, saldo: 485 },
    })
    await events.close()
  })

  test("carteira: refusing the first deposit ends the run with no payment", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { cenario: "carteira" })
    await events.until(has("credito.aguardando"), 10_000)
    expect((await post("/api/credito/recusar", sid)).status).toBe(202)
    const all = await events.until(fim, 10_000)
    expect(all.filter((m) => m.event === "credito.pix_enviado")).toHaveLength(0)
    expect(endOf(all)).toMatchObject({ status: "recusada", chamadas: 0, depositos: 0 })
    await events.close()
  })

  test("acompanhar: two paid deposits, then the R$ 10,00 limit stops it", async () => {
    const { fetch, post } = setup(credit)
    const sid = sessionId()
    const events = await openEvents(fetch, sid)
    await events.until(has("estado"))
    await post("/api/credito", sid, { cenario: "acompanhar" })
    await events.until(has("credito.aguardando"), 10_000)
    await post("/api/credito/aprovar", sid)
    await events.until(count("credito.aguardando", 2), 10_000)
    await post("/api/credito/aprovar", sid)
    expect(endOf(await events.until(fim, 10_000))).toMatchObject({
      status: "limite",
      limite: 1000,
      chamadas: 200,
      depositos: 2,
      saldo: 0,
    })
    await events.close()
  })

  test("an unknown request is refused", async () => {
    const { post } = setup(credit)
    const response = await post("/api/credito", sessionId(), { cenario: "tudo" })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ erro: "cenario_invalido" })
  })
})
