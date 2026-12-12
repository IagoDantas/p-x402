import { type PaidFetch, type PixPayer, simulatePayer, wrapFetch } from "@p-x402/client"
import {
  createRateLimiter,
  decodePaymentPayload,
  decodePaymentRequired,
  decodeSettlementResponse,
  type FetchLike,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  isPx402Error,
  type RateLimiter,
} from "@p-x402/core"
import { clock, type DemoHub, type HubEvent } from "./hub"
import { CLIENT_IP_HEADER } from "./seller"

/**
 * The demo buyer runs here, on the server, with the real `wrapFetch` from @p-x402/client. Visitors
 * are anonymous sessions (a random id kept in their browser); every run, charge and event belongs
 * to exactly one session, and a session only ever sees its own events.
 */

export const SESSION_ID = /^[A-Za-z0-9_-]{16,64}$/

export type RunMode = "auto" | "passos" | "reuso" | "credito"
export type StepAction = "pagar" | "tentar" | "recarregar"
/** How a prepaid-credit run tops up: the visitor approves each top-up, or up to a total limit. */
export type TopUpMode = "aprovar" | "auto"
export type RunEnd = "ok" | "erro" | "expirada" | "recusada"

/** Everything a session's page receives. Plain JSON, never payer data. */
export type SessionEvent = { type: string; at: number } & Record<string, unknown>

export interface AgentPolicy {
  /** Centavos. */
  maxPerRequest: number
  /** Centavos, per session until it is reset. */
  maxTotal: number
}

export interface DemoAgentOptions {
  hub: DemoHub
  /** The seller app (GET /relatorio behind pixPaywall), called in-process. */
  sellerFetch: FetchLike
  /** The facilitator app, called in-process for simulate-payment. */
  facilitatorFetch: FetchLike
  /** Merchant token, sent to the facilitator's dev simulate-payment route. */
  merchantToken: string
  resourceUrl: string
  initialPayerBalance?: number
  policy?: AgentPolicy
  /** Runs at the same time per session. Default 3. */
  maxRunsPerSession?: number
  /** Runs started per client IP per hour. Default 30. */
  runsPerIpPerHour?: number
  /** A step-mode run waits this long after the page's last SSE connection closes. Default 15000. */
  disconnectGraceMs?: number
  /** Caps how long a step-mode run waits for a click. Default: until its charge expires. */
  stepTimeoutMs?: number
  /** Delay of the "slow bank" option. Default 1500. */
  slowBankMs?: number
  /** Sessions kept in memory. Default 5000. */
  maxSessions?: number
  /** Retry pacing for the agent's wrapFetch. */
  retry?: { initialDelayMs: number; factor: number; maxDelayMs: number }
  now?: () => number
  /** Prepaid credit mode (DEMO_CREDIT=on). Absent: none of the credit code runs. */
  credit?: CreditDemoOptions
}

export interface CreditDemoOptions {
  /** The seller's credit route (GET /consulta), called in-process. */
  resourceUrl: string
  /** Price per call, centavos. */
  price: number
  /** Deposit and top-up amount, centavos. */
  deposit: number
  /** The largest total limit a visitor may pick, centavos. Approval mode always uses it. */
  maxLimit: number
  /** Credit runs per client IP per hour, on top of the shared run cap. Default 10. */
  runsPerIpPerHour?: number
  /** A paused approval run ends after this long. Default 60000. */
  approvalTimeoutMs?: number
  /** The same wait in a ready-made request (cenario), recorded with narration. Default 180000. */
  scenarioApprovalTimeoutMs?: number
  /** Minimum time per call, so a visitor can watch. Default 110. */
  callIntervalMs?: number
  /** The facilitator's statement for a credit (GET /credit/:creditId), read with the merchant token. */
  statement?: (creditId: string) => Promise<CreditStatementView | undefined>
}

export interface CreditStatementView {
  balance: string
  entries: { kind: string; amount: string }[]
}

/**
 * A ready-made request the visitor picks (the video demo). Each one is approval mode, and every
 * deposit, the first one included, waits for the visitor's "Já paguei" click.
 */
export type CreditScenario = "acompanhar" | "carteira" | "comparar"

export const CREDIT_SCENARIOS: Record<
  CreditScenario,
  { tickers: string[]; limit: number; maxCalls?: number }
> = {
  acompanhar: { tickers: ["PETR4"], limit: 1000 },
  carteira: { tickers: ["PETR4", "VALE3", "ITUB4", "BBDC4", "WEGE3"], limit: 1000 },
  comparar: { tickers: ["PETR4", "VALE3", "ITUB4"], limit: 500, maxCalls: 3 },
}

/** What a credit run counts, all from receipts the facilitator signed off on. */
interface CreditRunState {
  topUp: TopUpMode
  scenario?: CreditScenario
  /** Centavos the agent may deposit in this run. */
  limit: number
  calls: number
  debited: number
  deposits: number
  deposited: number
  /** Deposit offers (each one a PSP charge) seen by this run. */
  offers: number
  balance?: number
  creditId?: string
  /** The next receipt is shown decoded. */
  showNext: boolean
  shown: number
  /** What the last paid GET /consulta answered, sent with its receipt. */
  quote?: { ativo: string; preco: string }
}

/** A credit run hit one of its own caps (calls or charges). */
class CreditCap extends Error {
  constructor(readonly cap: "chamadas" | "cobrancas") {
    super(`credit run cap: ${cap}`)
  }
}

interface Gate {
  action: StepAction
  /** Epoch ms when the wait ends. */
  until?: number
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface Run {
  id: string
  session: Session
  /** The visitor's IP, passed to the seller so its per-IP charge cap counts each visitor. */
  ip: string
  mode: RunMode
  startedAt: number
  slow: boolean
  chargeId?: string
  expiresAt?: string
  pixSentAt?: number
  gate?: Gate
  retryGatePassed: boolean
  cancelled?: RunCancelled
  /** The PAYMENT-SIGNATURE that got the 200, kept so the visitor can try to reuse it. */
  proof?: string
  /** Prepaid credit runs only. */
  credit?: CreditRunState
}

interface Session {
  id: string
  touchedAt: number
  balances: { pagador: number; recebedor: number }
  paidFetch: PaidFetch
  listeners: Set<(event: SessionEvent) => void>
  runs: Map<string, Run>
  disconnectTimer?: ReturnType<typeof setTimeout>
  nextRun: number
  /** runId → the proof of a run that ended in 200 (the last few only). */
  proofs: Map<string, { signature: string; chargeId: string }>
  /** Centavos deposited as prepaid credit since the last reset (all credit runs together). */
  creditDeposited: number
  /** Bumped by every reset, so a cancelled run's late receipts do not count after it. */
  epoch: number
}

/** Ends a run that was waiting for a click. */
export class RunCancelled extends Error {
  constructor(readonly reason: "expirada" | "desconectada" | "reiniciada" | "parada" | "recusada") {
    super(`run ${reason}`)
  }
}

export type StartResult =
  | { ok: true; runId: string }
  | { ok: false; status: 400 | 409 | 429 | 503; error: string; retryAfterSeconds?: number }

const IDLE_SESSION_MS = 2 * 3600_000
const ORPHAN_TTL_MS = 60_000
/** Charge → run links kept for late PSP events; the daily reset clears them all. */
const MAX_OWNED_CHARGES = 20_000
/** Paid proofs kept per session for the "reuse the payment" action. */
const MAX_PROOFS = 10

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export function createDemoAgent(options: DemoAgentOptions) {
  const now = options.now ?? Date.now
  const initialPayerBalance = options.initialPayerBalance ?? 10_000
  const policy = options.policy ?? { maxPerRequest: 1000, maxTotal: 5000 }
  const maxRuns = options.maxRunsPerSession ?? 3
  const runsPerHour = options.runsPerIpPerHour ?? 30
  const graceMs = options.disconnectGraceMs ?? 15_000
  const slowBankMs = options.slowBankMs ?? 1500
  const maxSessions = options.maxSessions ?? 5000
  const retry = options.retry ?? { initialDelayMs: 150, factor: 1.2, maxDelayMs: 400 }
  const simulate = simulatePayer({
    facilitatorUrl: "http://facilitator.interno",
    token: options.merchantToken,
    fetch: options.facilitatorFetch,
  })

  const sessions = new Map<string, Session>()
  /** chargeId → the run that asked for it. */
  const owners = new Map<string, Run>()
  /** Hub events for charges whose 402 has not reached the agent yet. */
  let orphans = new Map<string, { at: number; events: HubEvent[] }>()
  let ipLimiter: RateLimiter = createRateLimiter({ limit: runsPerHour, windowMs: 3600_000, now })
  const creditOptions = options.credit
  const creditRunsPerHour = creditOptions?.runsPerIpPerHour ?? 10
  let creditIpLimiter: RateLimiter = createRateLimiter({
    limit: creditRunsPerHour,
    windowMs: 3600_000,
    now,
  })

  // ---------- sessions ----------

  function send(session: Session, event: Omit<SessionEvent, "at"> & { at?: number }) {
    const full = { at: clock(), ...event } as SessionEvent
    for (const listener of session.listeners) {
      try {
        listener(full)
      } catch (error) {
        console.error("demo-web: session listener failed", error)
      }
    }
  }

  function prune() {
    const cutoff = now() - IDLE_SESSION_MS
    for (const [id, session] of sessions) {
      if (session.listeners.size === 0 && session.runs.size === 0 && session.touchedAt < cutoff) {
        sessions.delete(id)
      }
    }
    if (sessions.size < maxSessions) return
    // Still full: drop the least recently used idle sessions.
    const idle = [...sessions.values()]
      .filter((s) => s.listeners.size === 0 && s.runs.size === 0)
      .sort((a, b) => a.touchedAt - b.touchedAt)
    for (const session of idle.slice(0, Math.ceil(maxSessions / 10))) sessions.delete(session.id)
  }

  function session(id: string): Session | undefined {
    if (!SESSION_ID.test(id)) return undefined
    let found = sessions.get(id)
    if (!found) {
      if (sessions.size >= maxSessions) prune()
      if (sessions.size >= maxSessions) return undefined
      found = {
        id,
        touchedAt: now(),
        balances: { pagador: initialPayerBalance, recebedor: 0 },
        paidFetch: undefined as unknown as PaidFetch,
        listeners: new Set(),
        runs: new Map(),
        nextRun: 1,
        proofs: new Map(),
        creditDeposited: 0,
        epoch: 0,
      }
      found.paidFetch = createPaidFetch(found)
      sessions.set(id, found)
    }
    found.touchedAt = now()
    return found
  }

  function snapshot(s: Session) {
    return {
      sessao: s.id,
      saldoInicialPagador: initialPayerBalance,
      saldos: { ...s.balances },
      gasto: s.paidFetch.spent,
      politica: { ...policy },
      limites: { comprasSimultaneas: maxRuns, comprasPorHora: runsPerHour },
      compras: [...s.runs.values()]
        .filter((run) => run.mode !== "credito")
        .map((run) => ({
          runId: run.id,
          modo: run.mode,
          aguardando: run.gate?.action ?? null,
          ...(run.gate?.until === undefined
            ? {}
            : { expiraEm: new Date(run.gate.until).toISOString() }),
        })),
      ...(creditOptions ? { credito: creditSnapshot(s, creditOptions) } : {}),
    }
  }

  function creditSnapshot(s: Session, cfg: CreditDemoOptions) {
    const run = [...s.runs.values()].find((r) => r.mode === "credito")
    return {
      preco: cfg.price,
      deposito: cfg.deposit,
      limiteMaximo: cfg.maxLimit,
      aprovacaoSegundos: Math.round((cfg.approvalTimeoutMs ?? 60_000) / 1000),
      execucao:
        run?.credit === undefined
          ? null
          : {
              runId: run.id,
              recarga: run.credit.topUp,
              cenario: run.credit.scenario ?? null,
              limite: run.credit.limit,
              chamadas: run.credit.calls,
              depositos: run.credit.deposits,
              depositado: run.credit.deposited,
              saldo: run.credit.balance ?? 0,
              aguardando: run.gate?.action ?? null,
              ...(run.gate?.until === undefined
                ? {}
                : { expiraEm: new Date(run.gate.until).toISOString() }),
            },
    }
  }

  // ---------- step gates ----------

  function waitFor(run: Run, action: StepAction, timeoutMs?: number): Promise<void> {
    if (run.cancelled) return Promise.reject(run.cancelled)
    const expiresIn = run.expiresAt ? Date.parse(run.expiresAt) - Date.now() : 300_000
    const timeout =
      timeoutMs ?? Math.max(0, Math.min(options.stepTimeoutMs ?? expiresIn, expiresIn))
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => cancelRun(run, new RunCancelled("expirada")), timeout)
      run.gate = { action, resolve, reject, timer, until: Date.now() + timeout }
      send(run.session, {
        type: run.mode === "credito" ? "credito.aguardando" : "aguardando",
        runId: run.id,
        acao: action,
        expiraEm: new Date(Date.now() + timeout).toISOString(),
      })
    })
  }

  function cancelRun(run: Run, reason: RunCancelled) {
    if (run.cancelled) return
    run.cancelled = reason
    const gate = run.gate
    run.gate = undefined
    if (gate) {
      clearTimeout(gate.timer)
      gate.reject(reason)
    }
  }

  // ---------- the buyer ----------

  function createPaidFetch(s: Session): PaidFetch {
    const runOf = (request: Request) => s.runs.get(request.headers.get("x-demo-run") ?? "")

    const traced: FetchLike = async (request) => {
      const run = runOf(request)
      const signature = request.headers.get(HEADER_PAYMENT_SIGNATURE)
      if (run && signature && run.mode === "passos" && !run.retryGatePassed) {
        await waitFor(run, "tentar")
        run.retryGatePassed = true
      }
      if (run) {
        send(s, {
          type: "http.pedido",
          runId: run.id,
          method: request.method,
          path: new URL(request.url).pathname,
          ...(signature
            ? {
                assinatura: signature,
                assinaturaDecodificada: safe(() => decodePaymentPayload(signature)),
              }
            : {}),
        })
      }
      const forwarded = new Request(request)
      forwarded.headers.delete("x-demo-run")
      if (run) forwarded.headers.set(CLIENT_IP_HEADER, run.ip)
      const response = await options.sellerFetch(forwarded)
      if (!run) return response

      const required = response.headers.get(HEADER_PAYMENT_REQUIRED)
      const paymentResponse = response.headers.get(HEADER_PAYMENT_RESPONSE)
      const decodedRequired = required ? safe(() => decodePaymentRequired(required)) : undefined
      const body =
        response.ok && paymentResponse
          ? await response
              .clone()
              .json()
              .catch(() => undefined)
          : undefined
      send(s, {
        type: "http.resposta",
        runId: run.id,
        status: response.status,
        ...(required && !signature
          ? { requisitos: required, requisitosDecodificados: decodedRequired }
          : {}),
        ...(paymentResponse
          ? {
              liquidacao: paymentResponse,
              liquidacaoDecodificada: safe(() => decodeSettlementResponse(paymentResponse)),
            }
          : {}),
        ...(response.headers.get("retry-after") !== null
          ? { retryAfter: response.headers.get("retry-after") }
          : {}),
        ...(body !== undefined ? { corpo: body } : {}),
      })

      if (response.ok && signature) run.proof = signature

      const accepted = decodedRequired?.accepts[0]
      const extra = record(accepted?.extra)
      if (response.status === 402 && !signature && typeof extra.chargeId === "string") {
        run.chargeId = extra.chargeId
        run.expiresAt = typeof extra.expiresAt === "string" ? extra.expiresAt : undefined
        owners.set(extra.chargeId, run)
        if (owners.size > MAX_OWNED_CHARGES) {
          const oldest = owners.keys().next().value
          if (oldest !== undefined) owners.delete(oldest)
        }
        send(s, {
          type: "cobranca",
          runId: run.id,
          chargeId: extra.chargeId,
          amount: accepted?.amount,
          brCode: extra.brCode,
          expiresAt: extra.expiresAt,
        })
        const pending = orphans.get(extra.chargeId)
        if (pending) {
          orphans.delete(extra.chargeId)
          for (const event of pending.events) route(event)
        }
        // Step mode: hold the 402 until the visitor clicks "pagar", so wrapFetch reserves the
        // amount against its policy only once they chose to pay.
        if (run.mode === "passos") await waitFor(run, "pagar")
      }
      return response
    }

    const payer: PixPayer = {
      paysBrCode: false,
      async pay(charge) {
        const run = owners.get(charge.chargeId)
        const sendPix = async () => {
          if (run) {
            run.pixSentAt = clock()
            send(s, {
              type: "pix.enviado",
              runId: run.id,
              chargeId: charge.chargeId,
              amount: charge.amount,
              gasto: s.paidFetch.spent,
              politica: { ...policy },
              lento: run.slow,
            })
          }
          await simulate.pay(charge)
        }
        if (!run?.slow) return sendPix()
        // A slow bank: the Pix is confirmed later, so the agent meets settlement_pending first.
        setTimeout(() => {
          sendPix().catch((error: unknown) => console.error("demo-web: simulate failed", error))
        }, slowBankMs)
      },
    }

    return wrapFetch(traced, { payer, policy, retry })
  }

  async function execute(run: Run) {
    const s = run.session
    let end: RunEnd = "erro"
    let error: Record<string, unknown> | undefined
    try {
      const response = await s.paidFetch(options.resourceUrl, { headers: { "x-demo-run": run.id } })
      end = response.ok ? "ok" : "erro"
      if (!response.ok) error = { code: `http_${response.status}` }
      if (response.ok && run.proof && run.chargeId) {
        s.proofs.set(run.id, { signature: run.proof, chargeId: run.chargeId })
        if (s.proofs.size > MAX_PROOFS) {
          const oldest = s.proofs.keys().next().value
          if (oldest !== undefined) s.proofs.delete(oldest)
        }
      }
      await response.body?.cancel().catch(() => undefined)
    } catch (caught) {
      const cause =
        isPx402Error(caught) && caught.cause instanceof RunCancelled ? caught.cause : caught
      if (cause instanceof RunCancelled) {
        end = "expirada"
        error = { code: cause.reason }
      } else if (isPx402Error(cause)) {
        error = { code: cause.code, reason: record(cause.details).reason ?? null }
      } else {
        console.error("demo-web: run failed", cause)
        error = { code: "unexpected_error" }
      }
    } finally {
      if (run.gate) clearTimeout(run.gate.timer)
      run.gate = undefined
      s.runs.delete(run.id)
      send(s, {
        type: "compra.fim",
        runId: run.id,
        status: end,
        totalMs: clock() - run.startedAt,
        gasto: s.paidFetch.spent,
        ...(error ? { erro: error } : {}),
      })
    }
  }

  /** The checks every new run passes: a valid session, the per-session and per-IP caps. */
  function admit(
    s: Session | undefined,
    sessionId: string,
    ip: string,
  ): Extract<StartResult, { ok: false }> | undefined {
    if (!s) {
      return sessionId && SESSION_ID.test(sessionId)
        ? { ok: false, status: 503, error: "sessoes_esgotadas" }
        : { ok: false, status: 400, error: "sessao_invalida" }
    }
    if (s.runs.size >= maxRuns) return { ok: false, status: 429, error: "limite_simultaneas" }
    const take = ipLimiter.take(ip)
    if (!take.ok) {
      return {
        ok: false,
        status: 429,
        error: "limite_por_hora",
        retryAfterSeconds: take.retryAfterSeconds,
      }
    }
    return undefined
  }

  function start(
    sessionId: string,
    ip: string,
    mode: "auto" | "passos",
    slow: boolean,
  ): StartResult {
    const s = session(sessionId)
    const refused = admit(s, sessionId, ip)
    if (refused || !s) return refused ?? { ok: false, status: 400, error: "sessao_invalida" }
    const run: Run = {
      id: `c${s.nextRun++}`,
      session: s,
      ip,
      mode,
      startedAt: clock(),
      slow,
      retryGatePassed: false,
    }
    s.runs.set(run.id, run)
    send(s, { type: "compra.inicio", runId: run.id, modo: mode, lento: slow, at: run.startedAt })
    void execute(run)
    return { ok: true, runId: run.id }
  }

  /**
   * Sends the proof of an earlier paid run (`runId`, or the latest one) to the seller once more,
   * exactly as a client replaying a captured PAYMENT-SIGNATURE would. The paywall and facilitator
   * decide; the expected answer is a 402 with charge_already_consumed. Nothing is paid.
   */
  function reuse(sessionId: string, ip: string, runId?: string): StartResult {
    const s = SESSION_ID.test(sessionId) ? sessions.get(sessionId) : undefined
    const proofId = runId ?? [...(s?.proofs.keys() ?? [])].at(-1)
    const proof = proofId === undefined ? undefined : s?.proofs.get(proofId)
    if (!s || !proof || proofId === undefined) {
      return SESSION_ID.test(sessionId)
        ? { ok: false, status: 409, error: "nada_para_reusar" }
        : { ok: false, status: 400, error: "sessao_invalida" }
    }
    if ([...s.runs.values()].some((r) => r.mode === "reuso" && r.chargeId === proof.chargeId)) {
      return { ok: false, status: 409, error: "compra_em_andamento" }
    }
    const refused = admit(s, sessionId, ip)
    if (refused) return refused
    const run: Run = {
      id: `c${s.nextRun++}`,
      session: s,
      ip,
      mode: "reuso",
      startedAt: clock(),
      slow: false,
      chargeId: proof.chargeId,
      retryGatePassed: true,
    }
    s.runs.set(run.id, run)
    // The facilitator's /verify event for this charge belongs to the reuse run while it lasts;
    // the paid run gets the charge back afterwards (late refund or dispute events).
    const previousOwner = owners.get(proof.chargeId)
    owners.set(proof.chargeId, run)
    send(s, {
      type: "compra.inicio",
      runId: run.id,
      modo: "reuso",
      origem: proofId,
      chargeId: proof.chargeId,
      lento: false,
      at: run.startedAt,
    })
    void executeReuse(run, proof.signature).finally(() => {
      if (owners.get(proof.chargeId) === run && previousOwner) {
        owners.set(proof.chargeId, previousOwner)
      }
    })
    return { ok: true, runId: run.id }
  }

  async function executeReuse(run: Run, signature: string) {
    const s = run.session
    let end: RunEnd = "erro"
    let error: Record<string, unknown> | undefined
    try {
      send(s, {
        type: "http.pedido",
        runId: run.id,
        method: "GET",
        path: new URL(options.resourceUrl).pathname,
        assinatura: signature,
        assinaturaDecodificada: safe(() => decodePaymentPayload(signature)),
        reuso: true,
      })
      const response = await options.sellerFetch(
        new Request(options.resourceUrl, {
          headers: { [HEADER_PAYMENT_SIGNATURE]: signature, [CLIENT_IP_HEADER]: run.ip },
        }),
      )
      const paymentResponse = response.headers.get(HEADER_PAYMENT_RESPONSE)
      const settlement = paymentResponse
        ? safe(() => decodeSettlementResponse(paymentResponse))
        : undefined
      await response.body?.cancel().catch(() => undefined)
      send(s, {
        type: "http.resposta",
        runId: run.id,
        status: response.status,
        reuso: true,
        ...(paymentResponse
          ? { liquidacao: paymentResponse, liquidacaoDecodificada: settlement }
          : {}),
      })
      if (response.status === 402) {
        end = "recusada"
        error = { code: settlement?.errorReason ?? "http_402" }
      } else {
        error = { code: `http_${response.status}` }
      }
    } catch (caught) {
      console.error("demo-web: reuse failed", caught)
      error = { code: "unexpected_error" }
    } finally {
      s.runs.delete(run.id)
      send(s, {
        type: "compra.fim",
        runId: run.id,
        status: end,
        totalMs: clock() - run.startedAt,
        gasto: s.paidFetch.spent,
        ...(error ? { erro: error } : {}),
      })
    }
  }

  /** Advances the session's step-mode run that waits for `action`. */
  function step(sessionId: string, action: StepAction): StartResult {
    const s = SESSION_ID.test(sessionId) ? sessions.get(sessionId) : undefined
    const run = s && [...s.runs.values()].find((r) => r.gate?.action === action)
    if (!run?.gate) return { ok: false, status: 409, error: "nada_aguardando" }
    const gate = run.gate
    run.gate = undefined
    clearTimeout(gate.timer)
    gate.resolve()
    return { ok: true, runId: run.id }
  }

  // ---------- prepaid credit (DEMO_CREDIT=on) ----------

  /**
   * One credit run: the real `wrapFetch` with credit on, a fresh Ed25519 key (so a fresh credit at
   * the seller) per run, calls to the centavo-priced route until the chosen top-up mode stops it.
   * Balances shown to the visitor come from the facilitator's receipts and statement only.
   */
  function startCredit(
    sessionId: string,
    ip: string,
    topUp: TopUpMode,
    limit: number,
    scenario?: CreditScenario,
  ): StartResult {
    const cfg = creditOptions
    if (!cfg) return { ok: false, status: 400, error: "credito_desligado" }
    const s = session(sessionId)
    if (s && [...s.runs.values()].some((r) => r.mode === "credito")) {
      return { ok: false, status: 409, error: "credito_em_andamento" }
    }
    // The fictitious bank pays at most maxLimit in credit per session until a reset (the per-call
    // policy caps the rest), so its balance never goes below zero.
    const left = s ? cfg.maxLimit - s.creditDeposited : cfg.maxLimit
    if (s && left < cfg.deposit) return { ok: false, status: 409, error: "limite_credito_sessao" }
    if (s && s.runs.size < maxRuns) {
      // Checked before the shared cap so a refused credit start does not spend a shared run.
      const take = creditIpLimiter.take(ip)
      if (!take.ok) {
        return {
          ok: false,
          status: 429,
          error: "limite_por_hora",
          retryAfterSeconds: take.retryAfterSeconds,
        }
      }
    }
    const refused = admit(s, sessionId, ip)
    if (refused || !s) return refused ?? { ok: false, status: 400, error: "sessao_invalida" }
    const run: Run = {
      id: `c${s.nextRun++}`,
      session: s,
      ip,
      mode: "credito",
      startedAt: clock(),
      slow: false,
      retryGatePassed: true,
      credit: {
        topUp: scenario ? "aprovar" : topUp,
        ...(scenario ? { scenario } : {}),
        limit: Math.min(
          scenario
            ? Math.min(CREDIT_SCENARIOS[scenario].limit, cfg.maxLimit)
            : topUp === "aprovar"
              ? cfg.maxLimit
              : limit,
          left,
        ),
        calls: 0,
        debited: 0,
        deposits: 0,
        deposited: 0,
        offers: 0,
        showNext: true,
        shown: 0,
      },
    }
    s.runs.set(run.id, run)
    send(s, {
      type: "credito.inicio",
      runId: run.id,
      recarga: run.credit?.topUp,
      cenario: scenario ?? null,
      limite: run.credit?.limit,
      preco: cfg.price,
      deposito: cfg.deposit,
      at: run.startedAt,
    })
    void executeCredit(run, cfg)
    return { ok: true, runId: run.id }
  }

  /** The visitor's "parar" (or "não aprovar"): ends the session's credit run. */
  function stopCredit(sessionId: string, reason: "parada" | "recusada"): StartResult {
    const s = SESSION_ID.test(sessionId) ? sessions.get(sessionId) : undefined
    const run = s && [...s.runs.values()].find((r) => r.mode === "credito")
    if (!run || run.cancelled) return { ok: false, status: 409, error: "nada_aguardando" }
    if (reason === "recusada" && run.gate?.action !== "recarregar") {
      return { ok: false, status: 409, error: "nada_aguardando" }
    }
    cancelRun(run, new RunCancelled(reason))
    return { ok: true, runId: run.id }
  }

  function creditFetch(run: Run, c: CreditRunState, cfg: CreditDemoOptions): PaidFetch {
    const s = run.session
    const origin = new URL(cfg.resourceUrl).origin
    // Each top-up is one PSP charge; the policy stops at the limit, this is a second fence.
    const maxOffers = Math.floor(c.limit / cfg.deposit) + 2
    const epoch = s.epoch

    /** Deposit charges already offered: a pending deposit is offered again with the same id. */
    const seen = new Set<string>()

    const traced: FetchLike = async (request) => {
      const signature = request.headers.get(HEADER_PAYMENT_SIGNATURE)
      const decoded = signature ? safe(() => decodePaymentPayload(signature)) : undefined
      const kind = record(decoded?.payload).type
      // A paid deposit is always presented, even after a stop, so the money lands in the ledger.
      if (run.cancelled && kind !== "deposit") throw run.cancelled
      const show = signature !== null && (kind === "deposit" || c.showNext)
      if (show) {
        send(s, {
          type: "credito.pedido",
          runId: run.id,
          n: c.calls + 1,
          method: request.method,
          path: new URL(request.url).pathname,
          assinatura: signature,
          assinaturaDecodificada: decoded,
        })
      }
      const forwarded = new Request(request)
      forwarded.headers.set(CLIENT_IP_HEADER, run.ip)
      const response = await options.sellerFetch(forwarded)
      const required = response.headers.get(HEADER_PAYMENT_REQUIRED)
      const paymentResponse = response.headers.get(HEADER_PAYMENT_RESPONSE)
      const decodedRequired = required ? safe(() => decodePaymentRequired(required)) : undefined
      const settlement = paymentResponse
        ? safe(() => decodeSettlementResponse(paymentResponse))
        : undefined

      c.quote = undefined
      if (response.status === 200) {
        const body = record(
          await response
            .clone()
            .json()
            .catch(() => undefined),
        )
        if (typeof body.ativo === "string" && typeof body.preco === "string") {
          c.quote = { ativo: body.ativo.slice(0, 12), preco: body.preco.slice(0, 12) }
        }
      }

      const offer = decodedRequired?.accepts.find((a) => a.scheme === "credit")
      const deposit = record(record(offer?.extra).deposit)
      const depositExtra = record(deposit.extra)
      const chargeId = typeof depositExtra.chargeId === "string" ? depositExtra.chargeId : undefined
      const fresh =
        response.status === 402 &&
        chargeId !== undefined &&
        !seen.has(chargeId) &&
        decodedRequired?.error !== "settlement_pending"
      if (fresh && chargeId !== undefined) {
        seen.add(chargeId)
        c.offers += 1
        owners.set(chargeId, run)
        if (owners.size > MAX_OWNED_CHARGES) {
          const oldest = owners.keys().next().value
          if (oldest !== undefined) owners.delete(oldest)
        }
        const pending = orphans.get(chargeId)
        if (pending) {
          orphans.delete(chargeId)
          for (const event of pending.events) route(event)
        }
        const amount = Number(deposit.amount)
        send(s, {
          type: "credito.oferta",
          runId: run.id,
          n: c.calls + 1,
          status: 402,
          motivo: decodedRequired?.error ?? null,
          chargeId,
          amount: deposit.amount,
          brCode: depositExtra.brCode,
          expiresAt: depositExtra.expiresAt,
          requisitos: required,
          requisitosDecodificados: decodedRequired,
          ...(settlement ? { liquidacaoDecodificada: settlement } : {}),
          cabeNoLimite: c.deposited + amount <= c.limit,
        })
        if (c.offers > maxOffers) throw new CreditCap("cobrancas")
        // Approval mode: a top-up waits for the visitor's click. The first deposit was the click
        // that started the run, except in a scenario, where every deposit waits for "Já paguei";
        // a top-up past the limit is refused by the policy without asking.
        if (
          c.topUp === "aprovar" &&
          (c.deposits > 0 || c.scenario !== undefined) &&
          c.deposited + amount <= c.limit
        ) {
          // A ready-made request is recorded with narration: it waits longer, with no visible countdown.
          await waitFor(
            run,
            "recarregar",
            c.scenario
              ? (cfg.scenarioApprovalTimeoutMs ?? 180_000)
              : (cfg.approvalTimeoutMs ?? 60_000),
          )
        }
      } else if (show) {
        send(s, {
          type: "credito.resposta",
          runId: run.id,
          n: c.calls + 1,
          status: response.status,
          ...(paymentResponse
            ? { liquidacao: paymentResponse, liquidacaoDecodificada: settlement }
            : {}),
          ...(response.headers.get("retry-after") !== null
            ? { retryAfter: response.headers.get("retry-after") }
            : {}),
        })
      }
      // A cancelled run still hands this answer to wrapFetch: the seller may have debited it, and
      // the receipt must be counted. The run loop stops before the next call.
      return response
    }

    const payer: PixPayer = {
      paysBrCode: false,
      async pay(charge) {
        if (run.cancelled) throw run.cancelled
        send(s, {
          type: "credito.pix_enviado",
          runId: run.id,
          chargeId: charge.chargeId,
          amount: charge.amount,
          simulado: true,
        })
        await simulate.pay(charge)
      },
    }

    return wrapFetch(traced, {
      payer,
      retry,
      policy: {
        maxPerRequest: cfg.deposit,
        maxTotal: c.limit,
        maxDeposit: cfg.deposit,
        maxCreditPerCall: cfg.price,
        allowedOrigins: [origin],
      },
      credit: {
        onReceipt(event) {
          c.calls += 1
          c.debited += Number(event.debited)
          c.balance = Number(event.balance)
          c.creditId = event.creditId
          if (event.deposit) {
            c.deposits += 1
            c.deposited += Number(event.deposit.amount)
            if (s.epoch === epoch) s.creditDeposited += Number(event.deposit.amount)
          }
          send(s, {
            type: "credito.recibo",
            runId: run.id,
            n: c.calls,
            debitado: event.debited,
            saldo: event.balance,
            depositos: c.deposits,
            depositado: c.deposited,
            ...(event.deposit ? { deposito: event.deposit.amount } : {}),
            ...(c.quote ? { cotacao: c.quote } : {}),
          })
          // Decoded exchanges: the first three calls and the call after each top-up.
          c.showNext = c.calls < 3 || event.deposit !== undefined
        },
      },
    })
  }

  async function executeCredit(run: Run, cfg: CreditDemoOptions) {
    const s = run.session
    const c = run.credit as CreditRunState
    const interval = cfg.callIntervalMs ?? 110
    // A full run at the largest limit is limit / price calls; this bounds a run whatever happens.
    const maxCalls = Math.floor(c.limit / cfg.price) + 5
    const plan = c.scenario ? CREDIT_SCENARIOS[c.scenario] : undefined
    const paid = creditFetch(run, c, cfg)
    let end = "erro"
    let error: Record<string, unknown> | undefined
    try {
      for (;;) {
        if (run.cancelled) throw run.cancelled
        // A scenario with a fixed number of calls (the comparison) ends here, with balance left.
        if (plan?.maxCalls !== undefined && c.calls >= plan.maxCalls) {
          end = "concluida"
          break
        }
        if (c.calls >= maxCalls) throw new CreditCap("chamadas")
        const started = now()
        const url = new URL(cfg.resourceUrl)
        if (plan) url.searchParams.set("ativo", plan.tickers[c.calls % plan.tickers.length] ?? "")
        const response = await paid(url.toString())
        await response.body?.cancel().catch(() => undefined)
        if (!response.ok) {
          error = { code: `http_${response.status}` }
          break
        }
        const wait = interval - (now() - started)
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      }
    } catch (caught) {
      const cause =
        isPx402Error(caught) && caught.cause instanceof Error ? caught.cause : (caught as unknown)
      if (cause instanceof RunCancelled) {
        end = cause.reason
      } else if (cause instanceof CreditCap) {
        end = "maximo"
        error = { code: cause.cap }
      } else if (
        isPx402Error(caught) &&
        caught.code === "policy_exceeded" &&
        record(caught.details).reason === "max_total"
      ) {
        end = "limite"
      } else if (isPx402Error(caught)) {
        error = { code: caught.code, reason: record(caught.details).reason ?? null }
      } else {
        console.error("demo-web: credit run failed", caught)
        error = { code: "unexpected_error" }
      }
    } finally {
      if (run.gate) clearTimeout(run.gate.timer)
      run.gate = undefined
      let statement: Record<string, unknown> | undefined
      if (c.creditId && cfg.statement) {
        const view = await cfg.statement(c.creditId).catch(() => undefined)
        if (view) {
          const count = (kind: string) => view.entries.filter((e) => e.kind === kind).length
          const sum = (kind: string) =>
            view.entries
              .filter((e) => e.kind === kind)
              .reduce((total, e) => total + Number(e.amount), 0)
          statement = {
            depositos: count("deposit"),
            depositado: sum("deposit"),
            debitos: count("debit"),
            debitado: -sum("debit") - sum("reversal"),
            estornos: count("reversal"),
            saldo: Number(view.balance),
          }
        }
      }
      s.runs.delete(run.id)
      send(s, {
        type: "credito.fim",
        runId: run.id,
        status: end,
        recarga: c.topUp,
        cenario: c.scenario ?? null,
        limite: c.limit,
        chamadas: c.calls,
        depositos: c.deposits,
        depositado: c.deposited,
        debitado: c.debited,
        saldo: c.balance ?? 0,
        cobrancas: c.offers,
        totalMs: clock() - run.startedAt,
        ...(statement ? { extrato: statement } : {}),
        ...(error ? { erro: error } : {}),
      })
    }
  }

  // ---------- routing hub events to their session ----------

  function route(event: HubEvent) {
    const chargeId = event.chargeId
    if (!chargeId) return
    const run = owners.get(chargeId)
    if (!run) {
      // The facilitator reports a charge before its 402 reaches the agent: hold it briefly.
      const t = now()
      if (orphans.size > 1000) {
        for (const [id, entry] of orphans) if (t - entry.at > ORPHAN_TTL_MS) orphans.delete(id)
      }
      const entry = orphans.get(chargeId) ?? { at: t, events: [] }
      entry.events.push(event)
      orphans.set(chargeId, entry)
      return
    }
    const s = run.session
    if (run.mode === "credito") {
      // Credit runs only show the deposits being paid; the per-call log stays per-call.
      if (event.type !== "pix.confirmado") return
      s.balances = {
        pagador: s.balances.pagador - event.amount,
        recebedor: s.balances.recebedor + event.amount,
      }
      send(s, { type: "credito.pix_confirmado", runId: run.id, chargeId, amount: event.amount })
      send(s, { type: "saldos", saldos: { ...s.balances } })
      return
    }
    if (event.type === "facilitator") {
      send(s, { ...event, runId: run.id })
      return
    }
    if (event.type === "pix.confirmado") {
      s.balances = {
        pagador: s.balances.pagador - event.amount,
        recebedor: s.balances.recebedor + event.amount,
      }
      send(s, {
        ...event,
        runId: run.id,
        ...(run.pixSentAt === undefined ? {} : { latenciaServidorMs: event.at - run.pixSentAt }),
      })
      send(s, { type: "saldos", saldos: { ...s.balances } })
      return
    }
    send(s, { ...event, runId: run.id })
  }

  const unsubscribeHub = options.hub.subscribe(route)

  // ---------- connections, resets ----------

  function connect(sessionId: string, listener: (event: SessionEvent) => void) {
    const s = session(sessionId)
    if (!s) return undefined
    s.listeners.add(listener)
    if (s.disconnectTimer) {
      clearTimeout(s.disconnectTimer)
      s.disconnectTimer = undefined
    }
    return {
      snapshot: snapshot(s),
      close() {
        s.listeners.delete(listener)
        s.touchedAt = now()
        if (s.listeners.size > 0 || s.disconnectTimer) return
        // Nobody is watching: paused step-mode runs give up after a grace period.
        s.disconnectTimer = setTimeout(() => {
          s.disconnectTimer = undefined
          if (s.listeners.size > 0) return
          for (const run of s.runs.values()) {
            if (run.mode === "passos" || run.mode === "credito") {
              cancelRun(run, new RunCancelled("desconectada"))
            }
          }
        }, graceMs)
      },
    }
  }

  function resetSession(s: Session) {
    for (const run of s.runs.values()) {
      cancelRun(run, new RunCancelled("reiniciada"))
      // A credit run stops at its next check; it leaves the session now, so the reset state and a
      // new credit run do not wait for it.
      if (run.mode === "credito") s.runs.delete(run.id)
    }
    s.epoch += 1
    s.creditDeposited = 0
    s.balances = { pagador: initialPayerBalance, recebedor: 0 }
    s.proofs.clear()
    s.paidFetch = createPaidFetch(s)
  }

  /** A visitor's own "start again": refused while one of their runs is still going. */
  function resetOne(sessionId: string): { ok: true } | { ok: false; status: 400 | 409 } {
    const s = SESSION_ID.test(sessionId) ? sessions.get(sessionId) : undefined
    if (!s) return SESSION_ID.test(sessionId) ? { ok: true } : { ok: false, status: 400 }
    const running = [...s.runs.values()].some(
      (run) => run.mode === "auto" || (run.mode === "credito" && run.gate === undefined),
    )
    if (running) return { ok: false, status: 409 }
    resetSession(s)
    send(s, { type: "estado", ...snapshot(s) })
    return { ok: true }
  }

  /** Clears every session's demo data (admin endpoint and the daily schedule). */
  function resetAll() {
    for (const s of sessions.values()) {
      resetSession(s)
      send(s, { type: "reiniciado" })
      send(s, { type: "estado", ...snapshot(s) })
    }
    for (const [id, s] of sessions) if (s.listeners.size === 0) sessions.delete(id)
    owners.clear()
    orphans = new Map()
    ipLimiter = createRateLimiter({ limit: runsPerHour, windowMs: 3600_000, now })
    creditIpLimiter = createRateLimiter({ limit: creditRunsPerHour, windowMs: 3600_000, now })
    options.hub.reset()
  }

  /** The session's current state, creating the session if needed. */
  function state(sessionId: string) {
    const s = session(sessionId)
    return s ? snapshot(s) : undefined
  }

  return {
    start,
    reuse,
    step,
    startCredit,
    stopCredit,
    connect,
    state,
    resetOne,
    resetAll,
    stats: () => ({
      sessions: sessions.size,
      runs: [...sessions.values()].reduce((n, s) => n + s.runs.size, 0),
      charges: owners.size,
    }),
    close: unsubscribeHub,
  }
}

export type DemoAgent = ReturnType<typeof createDemoAgent>
