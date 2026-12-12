// Browser side of the public demo. The buyer runs on the server (the real `wrapFetch` against
// `pixPaywall` and the facilitator); this page starts runs, streams the visitor's own events over
// SSE and draws them twice: as four plain-language moments for anyone, and as the full protocol
// log for engineers. Each visitor is an anonymous session: a random id kept in localStorage.
import { encode } from "uqr"

// ---------- types ----------

type Tone = "neutral" | "pix" | "warn" | "ok" | "err" | "wait"
type MomentState = "idle" | "active" | "wait" | "done" | "err"

interface HeaderDetail {
  label: string
  /** Text of the expander, when "Ver <label> decodificado" would mislead. */
  summary?: string
  hint?: string
  raw?: string
  decoded?: unknown
}

interface Step {
  id: number
  at: number
  /** Who talks to whom, e.g. "agente → API". */
  side: string
  tone: Tone
  http?: string
  title: string
  sim?: boolean
  note?: string
  pill?: { text: string; fast?: boolean }
  details?: HeaderDetail[]
}

interface Charge {
  chargeId: string
  amount: string
  brCode: string
  expiresAt: string
}

interface Story {
  /** 1: the API asks for payment. */
  asked?: { raw: string; decoded: unknown }
  /** 2: the Pix charge. */
  charge?: Charge
  /** 3: the payment. */
  paySent?: boolean
  payLatencyMs?: number
  /** 4: the retry with the proof. */
  retries: number
  pending: number
  delivered?: { status: number; raw?: string; decoded?: unknown; body?: unknown }
  /** Where the run stopped, when it did not deliver. */
  failure?: {
    moment: 1 | 2 | 3 | 4
    title: string
    text: string
    expired?: boolean
    /** The run was step-by-step: "try again" starts another one. */
    steps?: boolean
  }
}

interface Reuse {
  runId: string
  status: "running" | "refused" | "accepted" | "err"
  reason?: string
  raw?: string
  decoded?: unknown
}

interface Run {
  id: string
  mode: "auto" | "passos" | "reuso"
  /** For a reuse run: the paid run whose proof it sends again. */
  origin?: string
  startedAt: number
  status: "running" | "ok" | "err" | "expired" | "refused"
  totalMs?: number
  chargeId?: string
  waiting?: { action: "pagar" | "tentar"; until: number }
  steps: Step[]
  story: Story
  reuses: Reuse[]
}

type Ev = { type: string; at: number; runId?: string } & Record<string, unknown>

// ---------- constants and helpers ----------

const API = (document.querySelector<HTMLMetaElement>('meta[name="px402-api"]')?.content ?? "")
  .trim()
  .replace(/\/+$/, "")
const SESSION_KEY = "px402-demo-sessao"
const clock = () => performance.timeOrigin + performance.now()
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`missing #${id}`)
  return el as T
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value
    else node.setAttribute(key, value)
  }
  for (const child of children) {
    if (child === undefined || child === false) continue
    node.append(child)
  }
  return node
}

/** A paragraph from trusted markup (constants; protocol values go through escapeHtml). */
function html<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, markup: string) {
  const node = el(tag, { class: cls })
  node.innerHTML = markup
  return node
}

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const brlFormat = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })
const brl = (centavos: unknown) => brlFormat.format(Number(centavos ?? 0) / 100)

function ms(value: number): string {
  if (value < 10) return `${value.toFixed(1).replace(".", ",")} ms`
  if (value < 1000) return `${Math.round(value)} ms`
  return `${(value / 1000).toFixed(2).replace(".", ",")} s`
}

const offset = (value: number) => `+${ms(Math.max(0, value))}`

function short(value: string, keep = 10): string {
  return value.length <= keep * 2 + 1 ? value : `${value.slice(0, keep)}…${value.slice(-keep)}`
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

function countdown(untilMs: number): string {
  const left = Math.max(0, untilMs - Date.now())
  return `${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, "0")}`
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
}

/** JSON with keys, strings and numbers wrapped in spans. Text is escaped first. */
function highlightJson(value: unknown): string {
  const text = escapeHtml(JSON.stringify(value, null, 2) ?? "")
  return text.replace(
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(-?\d+(?:\.\d+)?|true|false|null)\b/g,
    (match, str: string | undefined, colon: string | undefined, literal: string | undefined) => {
      if (str !== undefined && colon !== undefined) return `<span class="k">${str}</span>${colon}`
      if (str !== undefined) return `<span class="s">${str}</span>`
      if (literal !== undefined) return `<span class="n">${literal}</span>`
      return match
    },
  )
}

/** QR code as an SVG path (one square per dark module). */
function qrSvg(text: string): string {
  const { data, size } = encode(text, { ecc: "M", border: 2 })
  let path = ""
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`
    })
  })
  return `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="QR Code da cobrança Pix de teste" shape-rendering="crispEdges"><path d="${path}" fill="#1b2f31"/></svg>`
}

function sessionId(): string {
  const fresh = `s_${crypto.randomUUID().replaceAll("-", "")}`
  try {
    const kept = localStorage.getItem(SESSION_KEY)
    if (kept && /^[A-Za-z0-9_-]{16,64}$/.test(kept)) return kept
    localStorage.setItem(SESSION_KEY, fresh)
  } catch {
    // storage blocked: this tab gets its own session
  }
  return fresh
}

// ---------- state ----------

const SESSION = sessionId()
const state = {
  runs: [] as Run[],
  /** The run the four moments show (never a reuse run). */
  story: undefined as string | undefined,
  /** The run the protocol log shows. */
  logRun: undefined as string | undefined,
  paidCharges: new Set<string>(),
  latencies: [] as number[],
  balances: { pagador: 0, recebedor: 0 },
  shown: { pagador: 0, recebedor: 0 },
  /** Price of GET /relatorio, in centavos, from the server. */
  price: 500,
  spent: 0,
  policy: { maxPerRequest: 1000, maxTotal: 5000 },
  provider: "",
  ready: false,
  /** Server clock minus browser clock, from /health. */
  skew: 0,
  nextStep: 1,
}

const toLocal = (serverAt: number) => serverAt - state.skew
const runById = (id: string | undefined) => state.runs.find((r) => r.id === id)
const storyRun = () => runById(state.story)
const stepRun = () => state.runs.find((r) => r.mode === "passos" && r.status === "running")
const busy = () => state.runs.some((r) => r.status === "running")

// ---------- API ----------

async function api(path: string, body?: unknown): Promise<Response> {
  return fetch(`${API}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-px402-sessao": SESSION },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function syncClock() {
  try {
    const t0 = clock()
    const response = await fetch(`${API}/health`)
    const t1 = clock()
    const { time } = (await response.json()) as { time: number }
    state.skew = time - (t0 + t1) / 2
  } catch {
    state.skew = 0
  }
}

const REFUSALS: Record<string, string> = {
  limite_simultaneas: "Espere uma compra terminar antes de começar outra.",
  limite_por_hora:
    "Este endereço de internet já fez muitas compras nesta hora. É um limite da demo contra abuso.",
  nada_aguardando: "Esse passo não está esperando um clique agora.",
  nada_para_reusar: "Não há um pagamento concluído para reenviar. Faça uma compra primeiro.",
  sessoes_esgotadas: "A demo está cheia agora. Tente de novo em alguns minutos.",
  compra_em_andamento:
    "Algo ainda está rodando: espere a compra ou a IA terminar (ou clique em Parar) e tente de novo.",
  sessao_invalida: "A demo não reconheceu esta sessão. Recarregue a página e tente de novo.",
  erro_inesperado: "A demo teve um erro inesperado. Tente de novo em alguns segundos.",
}

async function command(path: string, body: unknown) {
  try {
    const response = await api(path, body)
    if (response.ok) return true
    const { erro } = (await response.json().catch(() => ({}))) as { erro?: string }
    const wait = response.headers.get("retry-after")
    let text = REFUSALS[erro ?? ""] ?? `A demo recusou o pedido (${erro ?? response.status}).`
    if (erro === "limite_por_hora" && wait) {
      text = `${text} Libera em ${Math.max(1, Math.ceil(Number(wait) / 60))} min.`
    }
    notify(text)
  } catch {
    notify("Sem conexão com a demo. Verifique a internet e tente de novo.")
  }
  return false
}

let noticeTimer = 0
/** Errors stay until closed; confirmations fade. */
function notify(text: string, tone: "warn" | "ok" = "warn") {
  const node = $("notice")
  // Errors interrupt (alert); confirmations wait their turn (status). Clearing first makes a
  // repeated message announced again.
  node.setAttribute("role", tone === "ok" ? "status" : "alert")
  $("notice-text").textContent = ""
  node.dataset.tone = tone
  node.hidden = false
  requestAnimationFrame(() => {
    $("notice-text").textContent = text
  })
  clearTimeout(noticeTimer)
  if (tone === "ok") {
    noticeTimer = window.setTimeout(() => {
      node.hidden = true
    }, 5000)
  }
}

let lastAnnounced = ""
function announce(text: string) {
  if (text === lastAnnounced) return
  lastAnnounced = text
  $("announcer").textContent = text
}

// ---------- server events ----------

function addStep(run: Run, input: Omit<Step, "id">) {
  const step: Step = { ...input, id: state.nextStep++ }
  run.steps.push(step)
  run.steps.sort((a, b) => a.at - b.at)
  if (state.logRun === run.id) insertStepNode(run, step, true)
}

function newRun(ev: Ev): Run {
  const mode = ev.modo === "passos" ? "passos" : ev.modo === "reuso" ? "reuso" : "auto"
  return {
    id: String(ev.runId),
    mode,
    ...(typeof ev.origem === "string" ? { origin: ev.origem } : {}),
    ...(typeof ev.chargeId === "string" ? { chargeId: ev.chargeId } : {}),
    startedAt: toLocal(ev.at),
    status: "running",
    steps: [],
    story: { retries: 0, pending: 0 },
    reuses: [],
  }
}

function onEvent(ev: Ev) {
  if (ev.type.startsWith("credito.")) return onCreditEvent(ev)
  if (ev.type === "estado") return onSnapshot(ev)
  if (ev.type === "reiniciado") {
    clearLocal()
    if (credit.enabled) clearCredit()
    announce("A demo foi reiniciada. Os saldos voltaram ao início.")
    notify("A demo foi reiniciada. Os saldos voltaram ao início.", "ok")
    return
  }
  if (ev.type === "saldos") {
    setBalances(ev.saldos as typeof state.balances, true)
    renderCredit()
    return
  }
  if (ev.type === "compra.inicio") {
    const run = newRun(ev)
    state.runs.push(run)
    state.logRun = run.id
    if (run.mode === "reuso") {
      runById(run.origin)?.reuses.push({ runId: run.id, status: "running" })
      announce("Reenviando o mesmo comprovante.")
    } else {
      state.story = run.id
      announce(
        run.mode === "passos"
          ? "Passo a passo: o agente pediu o relatório."
          : "Compra iniciada: o agente pediu o relatório.",
      )
    }
    renderRuns()
    renderTimeline()
    renderStory()
    renderControls()
    return
  }
  const run = runById(ev.runId)
  if (!run) {
    if (ev.type === "liquidado") state.paidCharges.add(String(ev.chargeId))
    return
  }
  const at = toLocal(ev.at)
  const story = run.story

  switch (ev.type) {
    case "http.pedido": {
      const signed = typeof ev.assinatura === "string"
      if (signed && run.mode !== "reuso") story.retries++
      addStep(run, {
        at,
        side: "agente → API",
        tone: "neutral",
        http: `${ev.method} ${ev.path}`,
        title: ev.reuso
          ? "O mesmo comprovante, enviado de novo"
          : signed
            ? "Nova tentativa com o comprovante"
            : "Pedido sem pagamento",
        note: signed
          ? "O agente repete o pedido com o header <b>PAYMENT-SIGNATURE</b>, que aponta para a cobrança paga."
          : "O agente chama a API como qualquer cliente HTTP.",
        ...(signed
          ? {
              details: [
                {
                  label: "PAYMENT-SIGNATURE",
                  raw: String(ev.assinatura),
                  decoded: ev.assinaturaDecodificada,
                },
              ],
            }
          : {}),
      })
      break
    }
    case "http.resposta":
      onResponse(run, ev, at)
      break
    case "cobranca":
      run.chargeId = String(ev.chargeId)
      story.charge = {
        chargeId: String(ev.chargeId),
        amount: String(ev.amount),
        brCode: String(ev.brCode),
        expiresAt: String(ev.expiresAt),
      }
      addStep(run, {
        at,
        side: "API → agente",
        tone: "pix",
        title: "Cobrança Pix dentro do 402",
        note: `Cobrança <span class="mono">${escapeHtml(String(ev.chargeId))}</span> de ${brl(ev.amount)}, com BR Code copia e cola. Vale por ${validity(String(ev.expiresAt), toLocal(ev.at))}.`,
      })
      announce(`A API pediu ${brl(ev.amount)} e mandou uma cobrança Pix.`)
      renderRuns()
      break
    case "facilitator":
      onFacilitator(run, ev)
      break
    case "aguardando": {
      const action = ev.acao === "tentar" ? "tentar" : "pagar"
      run.waiting = { action, until: Date.parse(String(ev.expiraEm)) }
      addStep(run, {
        at,
        side: "você",
        tone: "wait",
        title:
          action === "pagar" ? "Esperando você pagar o Pix" : "Esperando você mandar o comprovante",
      })
      announce(
        action === "pagar"
          ? "Sua vez: clique em Pagar o Pix."
          : "Pix confirmado. Sua vez: clique em Mandar o comprovante.",
      )
      renderControls()
      focusStepButton()
      break
    }
    case "pix.enviado": {
      run.waiting = undefined
      story.paySent = true
      state.spent = Number(ev.gasto ?? state.spent)
      const policy = ev.politica as typeof state.policy | undefined
      addStep(run, {
        at,
        side: "agente → PSP",
        tone: "pix",
        sim: true,
        title: `O agente paga ${brl(ev.amount)} por Pix`,
        note: `Pagamento de teste acionado no PSP: nenhum dinheiro real se move. Política do agente: ${brl(ev.amount)} ≤ ${brl(policy?.maxPerRequest)} por compra; gasto ${brl(state.spent)} de ${brl(policy?.maxTotal)}.${ev.lento ? " Banco lento: a confirmação sai em 1,5 s." : ""}`,
      })
      announce("O agente pagou o Pix. Esperando o PSP confirmar.")
      renderSpent()
      renderControls()
      break
    }
    case "pix.confirmado": {
      const server = typeof ev.latenciaServidorMs === "number" ? ev.latenciaServidorMs : undefined
      if (server !== undefined) {
        state.latencies.push(server)
        story.payLatencyMs = server
      }
      addStep(run, {
        at,
        side: "PSP → facilitador",
        tone: "ok",
        title: "O PSP confirmou o Pix",
        note: `O facilitador registrou a cobrança como paga, pelo aviso do PSP (webhook) ou consultando o PSP.${server === undefined ? "" : ` Pix pago → confirmado em <b>${ms(server)}</b>.`}`,
        ...(server === undefined ? {} : { pill: { text: ms(server), fast: true } }),
      })
      flyCoin(Number(ev.amount))
      announce(`Pix confirmado: ${brl(ev.amount)} saíram do agente e entraram na conta da API.`)
      renderLatency()
      break
    }
    case "liquidado":
      state.paidCharges.add(String(ev.chargeId))
      break
    case "compra.fim":
      onRunEnd(run, ev)
      return
  }
  if (run.id === state.story) renderStory()
}

function onResponse(run: Run, ev: Ev, at: number) {
  const status = Number(ev.status)
  const story = run.story
  const settlement = ev.liquidacaoDecodificada as
    | { success?: boolean; errorReason?: string; transaction?: string; network?: string }
    | undefined
  const details: HeaderDetail[] = ev.liquidacao
    ? [{ label: "PAYMENT-RESPONSE", raw: String(ev.liquidacao), decoded: settlement }]
    : []

  if (run.mode === "reuso") {
    const reuse = runById(run.origin)?.reuses.find((r) => r.runId === run.id)
    if (reuse) {
      reuse.status = status === 402 ? "refused" : status >= 200 && status < 300 ? "accepted" : "err"
      if (settlement?.errorReason) reuse.reason = settlement.errorReason
      if (ev.liquidacao) {
        reuse.raw = String(ev.liquidacao)
        reuse.decoded = settlement
      }
    }
    const used = status === 402 && settlement?.errorReason === "charge_already_consumed"
    const accepted = status >= 200 && status < 300
    addStep(run, {
      at,
      side: "API → agente",
      tone: status === 402 ? "ok" : "err",
      http: status === 402 ? "402 Payment Required" : String(status),
      title: used
        ? "Recusado: este pagamento já foi usado"
        : status === 402
          ? "Recusado"
          : accepted
            ? "ACEITO: a proteção contra reuso falhou"
            : "Resposta inesperada",
      note: `Motivo: <span class="mono">${escapeHtml(settlement?.errorReason ?? "nenhum")}</span>.${status === 402 ? " O relatório não é entregue de novo e nenhum saldo muda." : ""}`,
      details,
    })
    announce(
      used
        ? "A API recusou o comprovante reusado: este pagamento já foi usado."
        : accepted
          ? "Atenção: a API aceitou o comprovante reusado."
          : "A API respondeu de forma inesperada ao comprovante reusado.",
    )
    return
  }

  if (status === 402 && ev.requisitos) {
    const decoded = ev.requisitosDecodificados as { accepts?: { amount?: string }[] } | undefined
    story.asked = { raw: String(ev.requisitos), decoded }
    addStep(run, {
      at,
      side: "API → agente",
      tone: "warn",
      http: "402 Payment Required",
      title: "A API pede pagamento",
      note: `O <span class="mono">pixPaywall</span> devolve o preço (${brl(decoded?.accepts?.[0]?.amount)}) e uma cobrança Pix no header <b>PAYMENT-REQUIRED</b>.`,
      details: [{ label: "PAYMENT-REQUIRED", raw: String(ev.requisitos), decoded }],
    })
    return
  }
  if (status === 402) {
    const pending = settlement?.errorReason === "settlement_pending"
    if (pending) story.pending++
    addStep(run, {
      at,
      side: "API → agente",
      tone: pending ? "warn" : "err",
      http: "402",
      title: pending ? "Pix ainda não confirmado" : "Pagamento recusado",
      note: pending
        ? `O PSP ainda não confirmou a cobrança (<span class="mono">settlement_pending</span>). O agente tenta de novo ${ev.retryAfter && ev.retryAfter !== "0" ? `em ${ev.retryAfter} s` : "em instantes"}.`
        : `Motivo: <span class="mono">${escapeHtml(settlement?.errorReason ?? "desconhecido")}</span>`,
      details,
    })
    return
  }
  if (status >= 200 && status < 300) {
    story.delivered = {
      status,
      ...(ev.liquidacao ? { raw: String(ev.liquidacao), decoded: settlement } : {}),
      body: ev.corpo,
    }
    addStep(run, {
      at,
      side: "API → agente",
      tone: "ok",
      http: `${status} OK`,
      title: "Relatório entregue",
      note: `Cobrança <b>${settlement?.success ? "consumida" : "não consumida"}</b>: <span class="mono">${escapeHtml(short(settlement?.transaction ?? "", 12))}</span> na rede <span class="mono">${escapeHtml(settlement?.network ?? "")}</span>.`,
      details: [
        ...details,
        { label: "Corpo da resposta", hint: "application/json", decoded: ev.corpo },
      ],
    })
    announce("A API conferiu o pagamento e entregou o relatório, com o recibo.")
    return
  }
  addStep(run, {
    at,
    side: "API → agente",
    tone: "err",
    http: status === 429 ? "429 Too Many Requests" : String(status),
    title: status === 429 ? "A API limitou as cobranças" : "Resposta inesperada da API",
    ...(status === 429
      ? {
          note: 'O <span class="mono">pixPaywall</span> limita quantas cobranças cada IP abre por minuto. Espere um pouco e tente de novo.',
        }
      : {}),
  })
}

function onFacilitator(run: Run, ev: Ev) {
  const at = toLocal(Number(ev.startedAt ?? ev.at))
  const pill = { text: ms(Number(ev.durationMs ?? 0)), fast: ev.ok === true }
  const reason = `<span class="mono">${escapeHtml(String(ev.reason ?? "inválido"))}</span>`
  if (ev.path === "/pix/charges") {
    addStep(run, {
      at,
      side: "API → facilitador",
      tone: ev.ok ? "neutral" : "err",
      http: "POST /pix/charges",
      title: "A API pede uma cobrança Pix ao facilitador",
      note: "O facilitador cria a cobrança no PSP e devolve os requisitos de pagamento.",
      pill,
    })
  } else if (ev.path === "/verify") {
    addStep(run, {
      at,
      side: "API → facilitador",
      tone: ev.ok ? "ok" : run.mode === "reuso" ? "neutral" : "warn",
      http: "POST /verify",
      title: ev.ok
        ? "Pagamento verificado"
        : run.mode === "reuso"
          ? "Verificação recusada"
          : "Verificação ainda sem Pix",
      note: ev.ok
        ? "O facilitador conferiu: cobrança paga, valor e destino certos. O handler da API roda agora."
        : reason,
      pill,
    })
  } else {
    addStep(run, {
      at,
      side: "API → facilitador",
      tone: ev.ok ? "ok" : "err",
      http: "POST /settle",
      title: ev.ok ? "Cobrança consumida" : "Consumo falhou",
      note: ev.ok
        ? "No Pix o dinheiro já chegou; aqui settle marca a cobrança como usada, uma única vez. A resposta leva o PAYMENT-RESPONSE."
        : reason,
      pill,
    })
  }
}

const END_TEXTS: Record<string, { title: string; text: string }> = {
  policy_exceeded: {
    title: "O limite do agente bloqueou o pagamento",
    text: "O agente só paga dentro do limite que o dono definiu. Nenhum Pix foi enviado.",
  },
  payment_timeout: {
    title: "A cobrança venceu antes da confirmação",
    text: "O PSP não confirmou o Pix a tempo. Nenhum relatório foi entregue.",
  },
  payer_failed: {
    title: "O pagamento Pix falhou",
    text: "O PSP recusou o pagamento de teste. Tente de novo.",
  },
  rate_limited: {
    title: "A API limitou as cobranças",
    text: "Muitas cobranças deste endereço em um minuto. Espere um pouco e tente de novo.",
  },
}

/** "Vale por 5 minutos", from the charge's own expiry. */
function validity(expiresAt: string, from: number): string {
  const minutes = Math.round((Date.parse(expiresAt) - from) / 60_000)
  return Number.isFinite(minutes) && minutes > 0
    ? `${minutes} ${minutes === 1 ? "minuto" : "minutos"}`
    : "alguns minutos"
}

function failedMoment(story: Story): 1 | 2 | 3 | 4 {
  if (!story.asked) return 1
  if (!story.paySent) return 3
  return 4
}

function onRunEnd(run: Run, ev: Ev) {
  run.waiting = undefined
  run.totalMs = Number(ev.totalMs ?? 0)
  state.spent = Number(ev.gasto ?? state.spent)
  const error = (ev.erro ?? {}) as { code?: string; reason?: string | null }
  if (run.mode === "reuso") {
    run.status = ev.status === "recusada" ? "refused" : ev.status === "ok" ? "ok" : "err"
    const reuse = runById(run.origin)?.reuses.find((r) => r.runId === run.id)
    if (reuse && reuse.status === "running") {
      reuse.status = "err"
      reuse.reason = error.code ?? "erro"
    }
  } else if (ev.status === "ok") {
    run.status = "ok"
    announce(
      `Compra concluída: ${brl(firstAmount(run.story))} saíram do agente para a API, e o agente recebeu o relatório. Saldos fictícios: agente ${brl(state.balances.pagador)}, API ${brl(state.balances.recebedor)}.`,
    )
  } else if (ev.status === "expirada") {
    run.status = "expired"
    const text =
      error.code === "desconectada"
        ? "A página ficou fechada e a compra parada foi cancelada."
        : error.code === "reiniciada"
          ? "A demo foi reiniciada no meio da compra."
          : "A compra ficou esperando um clique até o prazo acabar."
    run.story.failure = {
      steps: run.mode === "passos",
      moment: failedMoment(run.story),
      title: "Esta compra expirou",
      text,
      expired: true,
    }
    addStep(run, {
      at: toLocal(ev.at),
      side: "você",
      tone: "err",
      title: "Compra expirada",
      note: text,
    })
    announce(`Esta compra expirou. ${text}`)
  } else {
    run.status = "err"
    const code = error.code ?? "erro"
    const known = END_TEXTS[code]
    const text =
      error.reason === "max_total"
        ? `O agente já gastou ${brl(state.policy.maxTotal)}, o limite total desta sessão. Nenhum Pix foi enviado. Use “Começar de novo” no fim da página.`
        : (known?.text ?? `A compra parou com o código ${code}.`)
    run.story.failure = {
      steps: run.mode === "passos",
      moment: failedMoment(run.story),
      title: known?.title ?? "A compra não terminou",
      text,
    }
    addStep(run, {
      at: toLocal(ev.at),
      side: "agente",
      tone: "err",
      title: known?.title ?? `Compra falhou (${code})`,
      note: `<span class="mono">${escapeHtml(code)}</span>`,
    })
    announce(`${known?.title ?? "A compra não terminou"}. ${text}`)
  }
  renderRuns()
  renderSpent()
  renderControls()
  renderFlowSub()
  const story = run.mode === "reuso" ? runById(run.origin) : run
  if (story && story.id === state.story) {
    renderStory()
    if (run.mode !== "reuso") showOutcome(run)
  }
}

/** After a run ends, bring its outcome into view and keep keyboard focus somewhere useful. */
function showOutcome(run: Run) {
  window.setTimeout(() => {
    const target =
      run.status === "ok"
        ? $("moments").querySelector<HTMLElement>(".moment:nth-child(4)")
        : $("moments").querySelector<HTMLElement>('.moment[data-state="err"]')
    const box = target?.getBoundingClientRect()
    if (target && box && (box.bottom > window.innerHeight || box.top < 0)) {
      target.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    }
    const lost = document.activeElement === document.body || !document.activeElement?.isConnected
    if (lost || run.mode === "passos") {
      const next =
        run.status === "ok"
          ? $<HTMLButtonElement>("reuse")
          : $("moments").querySelector<HTMLElement>('[data-focus="failure-restart"]')
      next?.focus({ preventScroll: true })
    }
  }, 400)
}

function onSnapshot(ev: Ev) {
  state.provider = String(ev.provider ?? "")
  state.spent = Number(ev.gasto ?? 0)
  const amount = Number(record(ev.resource).amount)
  if (Number.isInteger(amount) && amount > 0) state.price = amount
  if (ev.politica) state.policy = ev.politica as typeof state.policy
  setBalances(ev.saldos as typeof state.balances, false)
  // Runs the server no longer knows about (a restart, a reset) cannot finish.
  const compras =
    (ev.compras as { runId: string; aguardando?: string | null; expiraEm?: string }[]) ?? []
  const live = new Set(compras.map((c) => c.runId))
  for (const run of state.runs) {
    // Events sent while the stream was down are lost: take the step the run waits for from the
    // server, or the page keeps offering a click the server no longer expects.
    const known = compras.find((c) => c.runId === run.id)
    if (run.status === "running" && known && run.mode === "passos") {
      const action = known.aguardando
      run.waiting =
        action === "pagar" || action === "tentar"
          ? { action, until: known.expiraEm ? Date.parse(known.expiraEm) : 0 }
          : undefined
      if (action === "tentar") run.story.paySent = true
    }
    if (run.status === "running" && !live.has(run.id)) {
      run.status = "expired"
      run.waiting = undefined
      if (run.mode !== "reuso") {
        run.story.failure =
          run.mode === "passos"
            ? {
                moment: failedMoment(run.story),
                title: "Esta compra expirou",
                text: "A conexão caiu e a compra parada foi cancelada.",
                expired: true,
                steps: true,
              }
            : {
                moment: failedMoment(run.story),
                title: "O resultado não chegou",
                text: "A conexão caiu durante a compra, então a página não viu o fim. Os saldos acima mostram se o Pix foi pago.",
                expired: true,
              }
      }
    }
  }
  state.ready = true
  onCreditSnapshot(ev)
  renderProvider()
  renderSpent()
  renderRuns()
  renderStory()
  renderControls()
  startAutoBuy()
}

function clearLocal() {
  state.runs = []
  state.story = undefined
  state.logRun = undefined
  state.paidCharges.clear()
  state.latencies = []
  stamped.clear()
  renderRuns()
  renderTimeline()
  renderLatency()
  renderStory()
  renderControls()
}

// ---------- SSE ----------

const EVENT_TYPES = [
  "estado",
  "reiniciado",
  "saldos",
  "compra.inicio",
  "compra.fim",
  "http.pedido",
  "http.resposta",
  "cobranca",
  "facilitator",
  "aguardando",
  "pix.enviado",
  "pix.confirmado",
  "liquidado",
  // Prepaid credit (sent only when the server has DEMO_CREDIT=on).
  "credito.inicio",
  "credito.oferta",
  "credito.aguardando",
  "credito.pix_enviado",
  "credito.pix_confirmado",
  "credito.pedido",
  "credito.resposta",
  "credito.recibo",
  "credito.fim",
]

function connectEvents() {
  const badge = $("sse-badge")
  const label = badge.querySelector("span:last-child") as HTMLElement
  const source = new EventSource(`${API}/api/eventos?sessao=${encodeURIComponent(SESSION)}`)
  let dropped = false
  const setState = (value: "open" | "connecting" | "error", text: string) => {
    badge.dataset.state = value
    label.textContent = text
  }
  source.addEventListener("open", () => {
    setState("open", "página conectada à demo")
    if (dropped) {
      dropped = false
      $("notice").hidden = true
    }
  })
  source.addEventListener("error", () => {
    setState(source.readyState === EventSource.CLOSED ? "error" : "connecting", "reconectando…")
    if (!dropped) {
      dropped = true
      notify("A conexão com a demo caiu. Tentando reconectar…")
    }
    if (!state.ready)
      $("cta-hint").textContent = "Não foi possível conectar à demo. Tentando de novo…"
  })
  for (const type of EVENT_TYPES) {
    source.addEventListener(type, (message) => {
      onEvent(JSON.parse((message as MessageEvent<string>).data) as Ev)
    })
  }
}

// ---------- rendering: parties ----------

function renderProvider() {
  const mock = state.provider === "mock"
  const name = state.provider === "abacatepay" ? "AbacatePay" : state.provider
  $("provider-badge").textContent = mock
    ? "PSP agora: simulado em memória (o AbacatePay está desligado nesta demo agora)"
    : `PSP agora: ${name}, modo de teste`
  $("timing-note").textContent = mock
    ? "Nesta demo o agente, a API, o facilitador e o PSP simulado rodam no mesmo processo, por isso os tempos são de milissegundos e nada sai do servidor."
    : `Nesta demo o agente, a API e o facilitador rodam no mesmo servidor, por isso as etapas internas levam milissegundos. Criar a cobrança, pagar o teste e cada /verify consultam o ${name} pela rede; a confirmação chega pelo webhook quando ele está ligado.`
  $("truth-real").textContent = mock
    ? "As chamadas HTTP e o protocolo x402, com o mesmo código dos pacotes, e a regra de uso único de cada pagamento."
    : `As chamadas HTTP e o protocolo x402, a cobrança Pix criada no ${name} (modo de teste), o aviso de pagamento do PSP (webhook) e a liberação do relatório.`
  $("truth-sim").textContent = mock
    ? "O PSP: nesta hora a demo usa um PSP em memória no lugar do AbacatePay. O pagamento também é simulado. Nenhum dinheiro real se move e os saldos são fictícios."
    : `O ato de pagar: em vez de abrir o app do banco, a demo aciona o pagamento de teste do ${name}. Nenhum dinheiro real se move e os saldos são fictícios.`
}

function renderSpent() {
  const max = state.policy.maxTotal
  $("policy-line").textContent =
    `Limite: ${brl(state.policy.maxPerRequest)} por compra, ${brl(max)} no total`
  $("spent-label").textContent = `Gasto: ${brl(state.spent)} de ${brl(max)}`
  const bar = $("spent-bar")
  bar.style.transform = `scaleX(${Math.min(1, state.spent / max)})`
  bar.classList.toggle("full", state.spent >= max)
}

function setBalances(next: { pagador: number; recebedor: number } | undefined, animate: boolean) {
  if (!next) return
  const previous = state.balances
  state.balances = { ...next }
  if (animate) {
    showDelta("payer-delta", next.pagador - previous.pagador)
    showDelta("merchant-delta", next.recebedor - previous.recebedor)
    tweenBalances()
  } else {
    state.shown = { ...next }
    paintBalances()
  }
}

function showDelta(id: string, delta: number) {
  if (delta === 0) return
  const node = $(id)
  node.textContent = `${delta > 0 ? "+" : "−"}${brl(Math.abs(delta))}`
  node.className = `delta ${delta > 0 ? "up" : "down"}`
  void node.offsetWidth // restart the animation
  node.classList.add("show")
}

let tween = 0
function tweenBalances() {
  const from = { ...state.shown }
  const to = { ...state.balances }
  const start = performance.now()
  const duration = reducedMotion() ? 0 : 600
  cancelAnimationFrame(tween)
  const frame = (now: number) => {
    const t = duration === 0 ? 1 : Math.min(1, (now - start) / duration)
    const eased = 1 - (1 - t) ** 3
    state.shown = {
      pagador: Math.round(from.pagador + (to.pagador - from.pagador) * eased),
      recebedor: Math.round(from.recebedor + (to.recebedor - from.recebedor) * eased),
    }
    paintBalances()
    if (t < 1) tween = requestAnimationFrame(frame)
  }
  tween = requestAnimationFrame(frame)
}

function paintBalances() {
  $("payer-balance").textContent = brl(state.shown.pagador)
  $("merchant-balance").textContent = brl(state.shown.recebedor)
}

/** The amount travels from the buyer to the seller when the PSP confirms the Pix. */
function flyCoin(amount: number) {
  const coin = $("coin")
  coin.textContent = brl(amount)
  coin.classList.remove("fly")
  void coin.offsetWidth
  coin.classList.add("fly")
}

function renderLatency() {
  const last = state.latencies.at(-1)
  const med = median(state.latencies)
  $("latency").textContent =
    last === undefined
      ? "Pix pago → PSP confirmou: –"
      : `Pix pago → PSP confirmou: ${ms(last)} na última compra, mediana ${ms(med ?? last)} em ${state.latencies.length}.`
}

// ---------- rendering: the four moments ----------

interface MomentView {
  n: string
  title: string
  state: MomentState
  plain: string
  tech: string
  /** Receipt stamp on the moment: the 402 that asks for payment, the 200 that delivers. */
  stamp?: "due" | "paid"
  extra?: Node[]
}

function techLine(markup: string) {
  return html("p", "m-tech", markup)
}

function moments(run: Run | undefined): MomentView[] {
  const s = run?.story ?? { retries: 0, pending: 0 }
  const running = run?.status === "running"
  const fail = s.failure
  const price = brl(state.price)
  const at = (n: 1 | 2 | 3 | 4, view: MomentView): MomentView =>
    fail && fail.moment === n ? { ...view, state: "err" } : view

  // 1. The API asks for payment.
  const m1: MomentView = at(1, {
    n: "1",
    title: "A API pede pagamento",
    state: s.asked ? "done" : running ? "active" : "idle",
    plain: s.asked
      ? `O agente pediu o relatório sem pagar. A API respondeu: “custa ${brl(firstAmount(s))}, pague antes”.`
      : running
        ? "O agente está pedindo o relatório à API…"
        : `O agente pede o relatório. A API não pede cadastro nem chave: responde com o preço, ${price}.`,
    tech: "<code>GET /relatorio</code> → <code>402 Payment Required</code> com o header <code>PAYMENT-REQUIRED</code>",
  })
  if (s.asked) m1.stamp = "due"
  if (s.asked)
    m1.extra = [
      detailNode({ label: "PAYMENT-REQUIRED", raw: s.asked.raw, decoded: s.asked.decoded }, "m1"),
    ]

  // 2. The Pix charge appears.
  const m2: MomentView = at(2, {
    n: "2",
    title: "A cobrança Pix aparece",
    state: s.charge ? "done" : s.asked || (running && run?.steps.length) ? "active" : "idle",
    plain: s.charge
      ? `Junto com o 402 veio uma cobrança Pix de ${brl(s.charge.amount)}, criada no PSP e válida por ${validity(s.charge.expiresAt, run?.startedAt ?? Date.now())}.`
      : "Junto com o 402 vem uma cobrança Pix com valor fixo, criada no PSP do vendedor.",
    tech: "a API pede a cobrança ao facilitador (<code>POST /pix/charges</code>), que a cria no PSP",
  })
  if (s.charge) m2.extra = [chargeNode(s.charge)]

  // 3. The payment is made.
  const waitingPay = run?.waiting?.action === "pagar"
  const m3: MomentView = at(3, {
    n: "3",
    title: "O Pix é pago",
    state: waitingPay
      ? "wait"
      : s.payLatencyMs !== undefined || s.delivered
        ? "done"
        : s.paySent
          ? "active"
          : "idle",
    plain: waitingPay
      ? "O agente está parado antes de pagar. Clique para ele pagar o Pix (pagamento de teste)."
      : s.payLatencyMs !== undefined || s.delivered
        ? `O agente pagou e o PSP confirmou${s.payLatencyMs === undefined ? "" : ` em ${ms(s.payLatencyMs)}`}: os ${brl(firstAmount(s))} saíram do saldo do agente e entraram no da API (saldos fictícios).`
        : s.paySent
          ? "O agente pagou o Pix. Esperando o PSP confirmar…"
          : "O agente paga o Pix dentro do limite que o dono definiu, e o PSP avisa quando o dinheiro chega.",
    tech: 'pagamento <span class="sim">simulado</span> no PSP; o facilitador fica sabendo pelo aviso do PSP (webhook) ou consultando o PSP',
  })
  if (waitingPay) m3.extra = [stepButton("pagar", "Pagar o Pix (simulado)", run)]

  // 4. The API delivers.
  const waitingRetry = run?.waiting?.action === "tentar"
  const m4: MomentView = at(4, {
    n: "4",
    title: "A API entrega",
    state: waitingRetry ? "wait" : s.delivered ? "done" : s.retries > 0 ? "active" : "idle",
    plain: waitingRetry
      ? "O Pix já foi pago. Clique para o agente pedir o relatório de novo, agora com o comprovante."
      : s.delivered
        ? "O agente pediu de novo com o comprovante. A API conferiu o pagamento, entregou o relatório e mandou o recibo."
        : s.retries > 0
          ? s.pending > 0
            ? `Pix ainda não confirmado pelo PSP: o agente tenta de novo (${s.pending}×)…`
            : "O agente pede de novo, com o comprovante. A API está conferindo…"
          : "O agente pede de novo com o comprovante. A API confere o pagamento e entrega o relatório com um recibo.",
    tech: "<code>GET /relatorio</code> + <code>PAYMENT-SIGNATURE</code> → <code>/verify</code> → relatório → <code>/settle</code> → <code>200 OK</code> + <code>PAYMENT-RESPONSE</code>",
  })
  if (waitingRetry) m4.extra = [stepButton("tentar", "Mandar o comprovante", run)]
  if (s.delivered) m4.extra = deliveredNodes(s.delivered)
  if (s.delivered) m4.stamp = "paid"

  return [m1, m2, m3, m4]
}

function firstAmount(story: Story): string {
  const accepts = record(story.asked?.decoded).accepts
  return Array.isArray(accepts) ? String(record(accepts[0]).amount ?? "0") : "0"
}

function kv(rows: [string, string][]): HTMLElement {
  return el("dl", { class: "kv" }, ...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]))
}

function deliveredNodes(delivered: NonNullable<Story["delivered"]>): Node[] {
  const settlement = record(delivered.decoded)
  const body = record(delivered.body)
  const items = Array.isArray(body.itens) ? (body.itens as unknown[]).map(record) : []
  const report = el(
    "div",
    { class: "report" },
    el("p", { class: "report-k" }, "O que o agente recebeu"),
    el("p", { class: "report-t" }, String(body.titulo ?? "Relatório")),
    items.length
      ? el(
          "table",
          {},
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { scope: "col" }, "Produto"),
              el("th", { scope: "col" }, "Unid."),
              el("th", { scope: "col" }, "Receita"),
            ),
          ),
          el(
            "tbody",
            {},
            ...items.map((item) =>
              el(
                "tr",
                {},
                el("td", {}, String(item.produto ?? "")),
                el("td", {}, String(item.unidades ?? "")),
                el("td", {}, String(item.receita ?? "")),
              ),
            ),
          ),
        )
      : false,
  )
  const receipt = el(
    "div",
    { class: "receipt" },
    el("p", { class: "report-k" }, "Recibo (header PAYMENT-RESPONSE)"),
    kv([
      ["sucesso", settlement.success === true ? "sim" : "não"],
      ["cobrança", String(settlement.transaction ?? "")],
      ["valor", brl(settlement.amount)],
      ["rede", String(settlement.network ?? "")],
    ]),
  )
  const nodes: Node[] = [el("div", { class: "delivered" }, report, receipt)]
  if (delivered.raw) {
    nodes.push(
      detailNode(
        { label: "PAYMENT-RESPONSE", raw: delivered.raw, decoded: delivered.decoded },
        "m4",
      ),
    )
  }
  return nodes
}

function stepButton(action: "pagar" | "tentar", label: string, run: Run | undefined): HTMLElement {
  const button = el(
    "button",
    { class: "btn btn-primary btn-step", type: "button", "data-focus": `step-${action}` },
    label,
  )
  button.addEventListener("click", () => {
    button.disabled = true
    void command("/api/passos", { acao: action }).then((ok) => {
      if (!ok) button.disabled = false
    })
  })
  const until = run?.waiting?.until
  return el(
    "div",
    { class: "step-cta" },
    button,
    until
      ? el("span", { class: "hint", "data-until": String(until) }, `vence em ${countdown(until)}`)
      : false,
  )
}

function failureNode(failure: NonNullable<Story["failure"]>): HTMLElement {
  const restart = el(
    "button",
    { class: "btn btn-ghost", type: "button", "data-focus": "failure-restart" },
    failure.expired ? "Começar outra compra" : "Tentar de novo",
  )
  restart.addEventListener("click", () => {
    if (failure.steps) {
      showStage()
      void command("/api/passos", { acao: "pedir" })
    } else void buy(1)
  })
  return el(
    "div",
    { class: "failure", role: "group", "aria-label": failure.title },
    el("p", {}, el("b", {}, `${failure.title}.`), ` ${failure.text}`),
    restart,
  )
}

/** When each stamp first landed, so it lands once although the list is rebuilt on every event. */
const stamped = new Map<string, number>()
const STAMP_MS = 260

/** Decorative only: the moment's heading already says its state to screen readers. */
function stampNode(run: Run | undefined, kind: "due" | "paid"): HTMLElement {
  const key = `${run?.id ?? ""}-${kind}`
  const first = stamped.get(key) ?? performance.now()
  stamped.set(key, first)
  const elapsed = performance.now() - first
  const node = el(
    "span",
    { class: `stamp ${kind}${elapsed < STAMP_MS ? " hit" : ""}`, "aria-hidden": "true" },
    el("span", { class: "big" }, kind === "due" ? "402" : "200"),
    el("span", { class: "small" }, kind === "due" ? "a pagar" : "pago"),
  )
  if (elapsed > 0 && elapsed < STAMP_MS) node.style.animationDelay = `-${Math.round(elapsed)}ms`
  return node
}

/** Keeps open <details> and keyboard focus across re-renders. */
function preserve(container: HTMLElement, render: () => void) {
  const open = new Set(
    Array.from(container.querySelectorAll<HTMLDetailsElement>("details[data-key]"))
      .filter((d) => d.open)
      .map((d) => d.dataset.key),
  )
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.focus
  const hadFocus = container.contains(document.activeElement)
  render()
  for (const d of Array.from(container.querySelectorAll<HTMLDetailsElement>("details[data-key]"))) {
    if (open.has(d.dataset.key)) d.open = true
  }
  if (hadFocus && focused) {
    container.querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus()
  }
}

function renderStory() {
  const run = storyRun()
  const list = $("moments")
  preserve(list, () => {
    list.replaceChildren(
      ...moments(run).map((m) => {
        const extra = m.extra ?? []
        const failure = run?.story.failure
        const item = el(
          "li",
          { class: `moment${m.stamp ? " has-stamp" : ""}`, "data-state": m.state },
          m.stamp ? stampNode(run, m.stamp) : false,
          el(
            "div",
            { class: "m-head" },
            el("span", { class: "m-n", "aria-hidden": "true" }, m.n),
            el(
              "h3",
              {},
              el("span", { class: "sr-only" }, `Momento ${m.n}: `),
              m.title,
              el("span", { class: "sr-only" }, ` (${STATE_WORDS[m.state]})`),
            ),
          ),
          el("p", { class: "m-plain" }, m.plain),
          techLine(m.tech),
          ...extra,
          failure && m.state === "err" ? failureNode(failure) : false,
        )
        return item
      }),
    )
  })
  renderNow(run)
  renderReplay(run)
}

const STATE_WORDS: Record<MomentState, string> = {
  idle: "ainda não aconteceu",
  active: "acontecendo",
  wait: "esperando você",
  done: "feito",
  err: "parou aqui",
}

function renderNow(run: Run | undefined) {
  const now = $("now")
  let text: string
  if (!state.ready) text = "Conectando à demo…"
  else if (!run) text = "Clique em <b>Ver a compra acontecer</b> para começar."
  else if (run.status === "ok")
    text = `Compra concluída em <b>${ms(run.totalMs ?? 0)}</b>${run.mode === "passos" ? " (contando o tempo dos seus cliques)" : ""}: ${brl(firstAmount(run.story))} foram do agente para a API, e o agente recebeu o relatório.`
  else if (run.status === "running")
    text =
      run.waiting?.action === "pagar"
        ? "Sua vez: clique em <b>Pagar o Pix</b> no momento 3."
        : run.waiting?.action === "tentar"
          ? "Sua vez: clique em <b>Mandar o comprovante</b> no momento 4."
          : "Acontecendo agora…"
  else
    text = `<b>${escapeHtml(run.story.failure?.title ?? "A compra não terminou")}.</b> Veja o momento marcado abaixo.`
  now.innerHTML = text
  now.dataset.tone = run?.status ?? "idle"
}

function renderReplay(run: Run | undefined) {
  const section = $("replay")
  section.hidden = run?.status !== "ok"
  if (run?.status !== "ok") return
  const body = $("replay-body")
  preserve(body, () => {
    const last = run.reuses.at(-1)
    if (!last) {
      body.replaceChildren()
      return
    }
    if (last.status === "running") {
      body.replaceChildren(el("p", { class: "m-plain" }, "Reenviando…"))
      return
    }
    const refused = last.status === "refused"
    const used = refused && last.reason === "charge_already_consumed"
    const kept = `O relatório não foi entregue de novo e os saldos não mudaram: agente ${brl(state.balances.pagador)}, API ${brl(state.balances.recebedor)}.`
    const nodes: Node[] = [
      el(
        "p",
        { class: `verdict ${refused ? "refused" : "err"}` },
        el(
          "b",
          {},
          refused
            ? "Recusado, como esperado."
            : last.status === "accepted"
              ? "ACEITO: a proteção contra reuso falhou."
              : "Resposta inesperada.",
        ),
        refused
          ? used
            ? ` A API respondeu 402: este pagamento já foi usado (charge_already_consumed). ${kept}`
            : ` A API respondeu 402 (${last.reason ?? "sem motivo"}). ${kept}`
          : last.status === "accepted"
            ? " A API entregou o relatório de novo com o mesmo comprovante. Isso não deveria acontecer."
            : ` Código: ${last.reason ?? "desconhecido"}.`,
      ),
    ]
    if (last.raw)
      nodes.push(
        detailNode(
          {
            label: "PAYMENT-RESPONSE",
            summary: "Ver o PAYMENT-RESPONSE do 402 (success: false)",
            raw: last.raw,
            decoded: last.decoded,
          },
          `reuse-${last.runId}`,
        ),
      )
    body.replaceChildren(...nodes)
  })
  $<HTMLButtonElement>("reuse").disabled = busy()
  $<HTMLButtonElement>("again").disabled = busy()
}

// ---------- rendering: the protocol log ----------

function renderRuns() {
  $("runs").replaceChildren(
    ...state.runs.slice(-8).map((run) => {
      const status =
        run.status === "ok"
          ? "concluída"
          : run.status === "refused"
            ? "recusada"
            : run.status === "err"
              ? "falhou"
              : run.status === "expired"
                ? "expirada"
                : "em andamento"
      const dot =
        run.status === "ok" || run.status === "refused"
          ? " ok"
          : run.status === "running"
            ? ""
            : " err"
      const kind =
        run.mode === "passos"
          ? " passo a passo"
          : run.mode === "reuso"
            ? ` reenvio da #${(run.origin ?? "").replace(/^c/, "")}`
            : ""
      const button = el(
        "button",
        {
          type: "button",
          "aria-current": String(run.id === state.logRun),
          "data-focus": `run-${run.id}`,
        },
        el("i", { class: `s${dot}`, "aria-hidden": "true" }),
        `#${run.id.replace(/^c/, "")}${kind}`,
        el("span", { class: "sr-only" }, `, ${status}`),
        run.totalMs === undefined ? "" : ` · ${ms(run.totalMs)}`,
      )
      button.addEventListener("click", () => {
        state.logRun = run.id
        renderRuns()
        renderTimeline()
        $(`timeline`).focus()
      })
      return button
    }),
  )
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.focus
  if (focused?.startsWith("run-") && !document.activeElement?.isConnected) {
    $("runs").querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus()
  }
}

function renderFlowSub() {
  const run = runById(state.logRun)
  const sub = $("flow-sub")
  if (!run) {
    sub.textContent = "Faça uma compra para ver cada chamada."
    return
  }
  const status =
    run.status === "running"
      ? "em andamento"
      : run.status === "ok"
        ? `${ms(run.totalMs ?? 0)} do pedido ao 200${run.mode === "passos" ? ", com o tempo dos seus cliques" : ""}`
        : run.status === "refused"
          ? "reenvio recusado, como esperado"
          : run.status === "expired"
            ? "expirada"
            : "falhou"
  sub.textContent =
    run.mode === "reuso"
      ? `Reenvio do comprovante da compra #${(run.origin ?? "").replace(/^c/, "")} · ${run.chargeId ?? ""} · ${status}`
      : `Compra #${run.id.replace(/^c/, "")}${run.chargeId ? ` · ${run.chargeId}` : ""} · ${status}`
}

function renderTimeline() {
  const run = runById(state.logRun)
  $("timeline").replaceChildren()
  renderFlowSub()
  if (!run) return
  for (const step of run.steps) insertStepNode(run, step, false)
}

function insertStepNode(run: Run, step: Step, animate: boolean) {
  const list = $("timeline")
  const node = stepNode(run, step)
  if (animate) node.classList.add("enter")
  const after = Array.from(list.children).find(
    (child) => Number((child as HTMLElement).dataset.at) > step.at,
  )
  list.insertBefore(node, after ?? null)
  renderFlowSub()
}

function stepNode(run: Run, step: Step): HTMLElement {
  const title = el("p", { class: "step-title" })
  if (step.http) title.append(el("span", { class: "http" }, step.http))
  title.append(step.title)
  if (step.sim) title.append(el("span", { class: "sim" }, "simulado"))
  if (step.pill) {
    title.append(el("span", { class: `pill${step.pill.fast ? " fast" : ""}` }, step.pill.text))
  }
  const body = el("div", { class: "step-body" }, el("span", { class: "step-dot" }), title)
  if (step.note) body.append(html("p", "step-note", step.note))
  for (const detail of step.details ?? []) body.append(detailNode(detail))
  return el(
    "li",
    { class: "step", "data-tone": step.tone, "data-at": String(step.at) },
    el(
      "div",
      { class: "step-meta" },
      el("span", { class: "step-t" }, offset(step.at - run.startedAt)),
      el("span", { class: "step-side" }, step.side),
    ),
    body,
  )
}

function detailNode(detail: HeaderDetail, key?: string): HTMLElement {
  const pre = el("pre", { class: "code" })
  let markup = detail.decoded === undefined ? "" : highlightJson(detail.decoded)
  if (detail.raw) {
    markup += `${markup ? "\n\n" : ""}<span class="raw-l">valor do header (base64)</span>\n<span class="raw">${escapeHtml(detail.raw)}</span>`
  }
  pre.innerHTML = markup
  return el(
    "details",
    { class: "hdr", ...(key ? { "data-key": `${key}-${detail.label}` } : {}) },
    el(
      "summary",
      key ? { "data-focus": `summary-${key}-${detail.label}` } : {},
      el(
        "span",
        { class: "hdr-l" },
        detail.summary ?? (detail.raw ? `Ver ${detail.label} decodificado` : detail.label),
      ),
      el("span", { class: "hdr-h" }, detail.hint ?? (detail.raw ? "base64 → JSON" : "")),
    ),
    pre,
  )
}

function chargeNode(charge: Charge): HTMLElement {
  const qr = el("div", { class: "qr" })
  qr.innerHTML = qrSvg(charge.brCode)
  const copy = el("button", { class: "copy", type: "button", "data-focus": "copy" }, "Copiar")
  const copied = el("span", { class: "sr-only", role: "status" })
  copy.addEventListener("click", () => {
    navigator.clipboard.writeText(charge.brCode).then(
      () => {
        copy.textContent = "Copiado"
        copied.textContent = "BR Code copiado"
        setTimeout(() => {
          copy.textContent = "Copiar"
          copied.textContent = ""
        }, 1400)
      },
      () => undefined,
    )
  })
  const expires = el("dd", { "data-expires": charge.expiresAt, "data-charge": charge.chargeId })
  updateExpiry(expires)
  return el(
    "div",
    { class: "charge" },
    qr,
    el(
      "div",
      { class: "charge-info" },
      el("p", { class: "hint warn" }, "Cobrança de teste: não tente pagar com o app do seu banco."),
      el(
        "dl",
        { class: "kv" },
        el("dt", {}, "valor"),
        el("dd", {}, brl(charge.amount)),
        el("dt", {}, "cobrança"),
        el("dd", { class: "wrap" }, charge.chargeId),
        el("dt", {}, "situação"),
        expires,
      ),
      el("div", { class: "brcode" }, el("code", {}, charge.brCode), copy, copied),
    ),
  )
}

function updateExpiry(node: HTMLElement) {
  const chargeId = node.dataset.charge ?? ""
  const run = state.runs.find((r) => r.chargeId === chargeId && r.mode !== "reuso")
  if (
    run?.story.payLatencyMs !== undefined ||
    run?.story.delivered ||
    state.paidCharges.has(chargeId)
  ) {
    node.textContent = "paga"
    return
  }
  if (run && run.status !== "running") {
    node.textContent = "não paga, compra encerrada"
    return
  }
  const left = Date.parse(node.dataset.expires ?? "") - Date.now()
  node.textContent = left <= 0 ? "vencida" : `aberta, vence em ${countdown(Date.now() + left)}`
}

// ---------- controls ----------

function renderControls() {
  const buyButton = $<HTMLButtonElement>("buy")
  const steps = $<HTMLButtonElement>("start-steps")
  const hint = $("cta-hint")
  const stepping = stepRun()
  buyButton.disabled = !state.ready || stepping !== undefined
  steps.disabled = !state.ready || busy()
  $<HTMLButtonElement>("buy-3").disabled = !state.ready || stepping !== undefined
  if (!state.ready) hint.textContent = "Conectando à demo…"
  else if (stepping)
    hint.textContent = "Passo a passo em andamento: siga os botões nos momentos abaixo."
  else if (state.spent + state.price > state.policy.maxTotal)
    hint.textContent = `O agente chegou ao limite de ${brl(state.policy.maxTotal)}. Use “Começar de novo” no fim da página.`
  else
    hint.textContent =
      "Um clique roda tudo sozinho. O passo a passo pausa antes do pagamento e antes da entrega."
  const run = storyRun()
  if (run) renderReplay(run)
}

function focusStepButton() {
  requestAnimationFrame(() => {
    const button = $("moments").querySelector<HTMLElement>(".btn-step")
    if (!button) return
    button.focus({ preventScroll: true })
    button.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" })
  })
}

/** On narrow screens the moments sit below the fold: bring them up after a click. */
function showStage() {
  const target = $("palco")
  const top = target.getBoundingClientRect().top
  if (top > window.innerHeight * 0.5 || top < -10) {
    target.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
  }
}

async function buy(count: number) {
  const slow = $<HTMLInputElement>("slow-bank").checked
  showStage()
  for (let i = 0; i < count; i++) {
    if (!(await command("/api/compras", { lento: slow }))) break
  }
}

$("buy").addEventListener("click", () => void buy(1))
$("buy-3").addEventListener("click", () => void buy(3))
$("start-steps").addEventListener("click", () => {
  showStage()
  void command("/api/passos", { acao: "pedir" })
})
$("reuse").addEventListener("click", () => {
  const button = $<HTMLButtonElement>("reuse")
  button.disabled = true
  void command("/api/passos", { acao: "reusar", compra: state.story }).then((ok) => {
    if (!ok) button.disabled = busy()
  })
})
$("again").addEventListener("click", () => void buy(1))
$("notice-close").addEventListener("click", () => {
  $("notice").hidden = true
})
$("reset").addEventListener("click", async () => {
  if (await command("/api/sessao/reiniciar", {})) {
    clearLocal()
    if (credit.enabled) clearCredit()
    announce("Tudo zerado: saldos e limite do agente voltaram ao início.")
    notify("Tudo zerado: saldos e limite do agente voltaram ao início.", "ok")
    $("titulo").scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
    $("buy").focus({ preventScroll: true })
  }
})
$("supported-link").setAttribute("href", `${API}/facilitator/supported`)

setInterval(() => {
  document.querySelectorAll<HTMLElement>("[data-expires]").forEach(updateExpiry)
  document.querySelectorAll<HTMLElement>("[data-until]").forEach((node) => {
    node.textContent = `vence em ${countdown(Number(node.dataset.until))}`
  })
}, 1000)

// `?comprar=3` runs that many one-click purchases once the event stream is up (kiosk, screenshots).
let autoBuys = Math.min(3, Number(new URLSearchParams(location.search).get("comprar") ?? 0) || 0)
function startAutoBuy() {
  if (autoBuys <= 0) return
  const n = autoBuys
  autoBuys = 0
  void buy(n)
}

// ---------- prepaid credit tab (only when the server has DEMO_CREDIT=on) ----------

interface CreditView {
  enabled: boolean
  price: number
  deposit: number
  maxLimit: number
  approvalSeconds: number
  runId?: string
  running: boolean
  topUp: "aprovar" | "auto"
  limit: number
  calls: number
  balance: number
  deposits: number
  deposited: number
  shownCalls: number
  waitingUntil?: number
  /** The ready-made request of this run. */
  scenario: Scenario
  /** The deposit charge the agent is waiting on (from the last 402 credit offer). */
  offer?: { amount: number; brCode: string; expiresAt: string; chargeId: string; topUp: boolean }
}

type Scenario = "acompanhar" | "carteira" | "comparar"
const SCENARIO_ASK: Record<Scenario, string> = {
  acompanhar: "Acompanhe a PETR4 pra mim e me avise quando ela passar de R$ 36,50.",
  carteira: "Monitore minha carteira o dia todo: PETR4, VALE3, ITUB4, BBDC4 e WEGE3.",
  comparar: "Compare PETR4, VALE3 e ITUB4 agora. Qual está mais cara?",
}
const SCENARIO_PLAN: Record<Scenario, string> = {
  acompanhar:
    "Combinado. Vou consultar a PETR4 na API de cotações e te aviso quando passar de R$ 36,50.",
  carteira:
    "Combinado. Vou consultar as 5 ações em sequência, o dia todo, e só gasto o que você aprovar.",
  comparar: "Vou consultar as três agora e já te digo.",
}
/** The price the "acompanhar" request watches, in reais. */
const WATCH_TARGET = 36.5

const credit: CreditView = {
  enabled: false,
  price: 5,
  deposit: 500,
  maxLimit: 5000,
  approvalSeconds: 60,
  running: false,
  topUp: "aprovar",
  limit: 5000,
  calls: 0,
  balance: 0,
  deposits: 0,
  deposited: 0,
  shownCalls: 0,
  scenario: "acompanhar",
}

function creditRefusal(code: string, retryAfter: number | undefined): string | undefined {
  const wait =
    retryAfter && retryAfter > 0
      ? ` Tente de novo em ${retryAfter < 90 ? `${Math.ceil(retryAfter)} s` : `${Math.ceil(retryAfter / 60)} min`}.`
      : " Tente de novo mais tarde."
  const texts: Record<string, string> = {
    credito_em_andamento:
      "Sua IA já está rodando neste navegador (talvez em outra aba). Espere ela terminar ou clique em Parar.",
    limite_credito_sessao: `Sua IA já depositou ${brl(credit.maxLimit)} nesta sessão, o máximo da demo. Clique em Começar de novo para zerar os saldos e rodar outra vez.`,
    limite_por_hora: `Este endereço de internet já rodou a demo muitas vezes nesta hora (um limite contra abuso).${wait}`,
    limite_simultaneas:
      "Outra compra desta sessão ainda está rodando. Espere ela terminar e tente de novo.",
    credito_desligado:
      "O crédito pré-pago está desligado nesta demo agora. A aba Pagar por chamada continua funcionando.",
    recarga_invalida: "Escolha se a IA pede aprovação ou recarrega sozinha e tente de novo.",
    limite_invalido: "Escolha um limite de R$ 10,00, R$ 20,00 ou R$ 50,00 e tente de novo.",
    nada_aguardando:
      "A IA não está esperando resposta agora: a recarga já foi decidida ou o tempo acabou.",
  }
  return texts[code]
}

const CREDIT_ENDS: Record<string, string> = {
  concluida: "A IA terminou o pedido. O saldo que sobrou fica na API para a próxima vez.",
  limite: "A IA parou: a próxima recarga passaria do limite de gasto.",
  recusada: "A IA parou: você não pagou o Pix que ela pediu.",
  expirada: "A IA parou: a recarga esperou aprovação e o tempo acabou.",
  parada: "Você parou a IA.",
  reiniciada: "A demo foi reiniciada e a IA parou.",
  desconectada: "A página se desconectou e a IA parou.",
  maximo: "A IA parou no máximo de consultas desta demo.",
  erro: "A IA parou por um erro.",
}

const PER_CALL_TITLE = $("titulo").innerHTML
const CREDIT_TITLE =
  'Sua IA paga as APIs que usa <span class="pix">por&nbsp;Pix,</span> dentro do limite que você define e com a sua aprovação.'

function tabFromHash(): "compra" | "credito" {
  return location.hash === "#chamada" ? "compra" : "credito"
}

function selectTab(tab: "compra" | "credito", focus = false) {
  const onCredit = tab === "credito"
  $("titulo").innerHTML = onCredit ? CREDIT_TITLE : PER_CALL_TITLE
  document
    .querySelector<HTMLAnchorElement>(".skip")
    ?.setAttribute("href", onCredit ? "#credit-start" : "#cta")
  const hash = onCredit ? "#credito" : "#chamada"
  // Only the tab hashes are rewritten; a link to another anchor (#use) keeps its hash.
  if (
    location.hash !== hash &&
    (location.hash === "" || location.hash === "#credito" || location.hash === "#chamada")
  ) {
    history.replaceState(null, "", hash)
  }
  for (const [id, selected] of [
    ["tab-compra", !onCredit],
    ["tab-credito", onCredit],
  ] as const) {
    const button = $(id)
    button.setAttribute("aria-selected", String(selected))
    button.tabIndex = selected ? 0 : -1
  }
  $("cta").hidden = onCredit
  $("cta-hint").hidden = onCredit
  $("lede").hidden = onCredit
  $("c-honest").hidden = !onCredit
  $("palco").hidden = onCredit
  $("credito").hidden = !onCredit
  if (focus) $(onCredit ? "tab-credito" : "tab-compra").focus()
}

function onCreditSnapshot(ev: Ev) {
  const info = ev.credito as Record<string, unknown> | undefined
  if (!info) return
  if (!credit.enabled) {
    credit.enabled = true
    $("tabs").hidden = false
    selectTab(tabFromHash())
  }
  credit.price = Number(info.preco ?? credit.price)
  credit.deposit = Number(info.deposito ?? credit.deposit)
  credit.maxLimit = Number(info.limiteMaximo ?? credit.maxLimit)
  credit.approvalSeconds = Number(info.aprovacaoSegundos ?? credit.approvalSeconds)
  const live = info.execucao as Record<string, unknown> | null
  if (live) {
    if (isScenario(live.cenario)) credit.scenario = live.cenario
    if (credit.runId !== String(live.runId)) {
      $("c-log").replaceChildren()
      $("c-end").hidden = true
      clearChat()
      credit.price = Number(info.preco ?? credit.price)
      openingLines(true)
      setCreditNow("A IA está usando o saldo.", "running")
    }
    credit.runId = String(live.runId)
    credit.running = true
    if (live.aguardando === "recarregar" && typeof live.expiraEm === "string") {
      showApproval(Date.parse(live.expiraEm), false)
    }
    credit.topUp = live.recarga === "auto" ? "auto" : "aprovar"
    credit.limit = Number(live.limite)
    credit.calls = Number(live.chamadas)
    credit.balance = Number(live.saldo)
    credit.deposits = Number(live.depositos)
    credit.deposited = Number(live.depositado)
  } else if (credit.running) {
    // The server no longer runs it (a restart or a reset): the end event was lost.
    credit.running = false
    credit.waitingUntil = undefined
    $("c-ask").hidden = true
    $("c-live").hidden = true
    setCreditNow("O resultado desta execução não chegou à página.", "expired")
  }
  renderCredit()
}

function clearCredit() {
  credit.running = false
  credit.runId = undefined
  credit.calls = 0
  credit.balance = 0
  credit.deposits = 0
  credit.deposited = 0
  credit.shownCalls = 0
  credit.waitingUntil = undefined
  credit.offer = undefined
  $("c-log").replaceChildren()
  $("c-end").hidden = true
  hideApproval()
  clearChat()
  setCreditNow("Escolha um pedido e clique em <b>Pedir à IA</b>.", "idle")
  renderCredit()
}

function isScenario(value: unknown): value is Scenario {
  return value === "acompanhar" || value === "carteira" || value === "comparar"
}

function setCreditNow(markup: string, tone: string) {
  const node = $("c-now")
  node.innerHTML = markup
  node.dataset.tone = tone
}

function creditLog(line: string, details: HeaderDetail[] = []) {
  const item = el("li")
  const head = el("p", { class: "c-line" })
  head.innerHTML = line
  item.append(head, ...details.map((d) => detailNode(d)))
  $("c-log").prepend(item)
  // The newest few stay on screen; older exchanges are not needed to follow the run.
  while ($("c-log").children.length > 14) $("c-log").lastElementChild?.remove()
}

// ---------- the scripted AI conversation (illustrative: no model, every number from the events) ----------

interface ChatState {
  /** "acompanhar": which side of the target the last quote was on. */
  above?: boolean
  /** Times the watched price went past the target in this run, and the bubble that reports them. */
  alerts: number
  alert?: HTMLElement
  /** The last quote of each ticker (the portfolio and the comparison). */
  last: Map<string, number>
  /** The tool line that counts the paid calls since the last deposit. */
  calls?: HTMLElement
}
const chat: ChatState = { alerts: 0, last: new Map() }

/**
 * Lines appear one after the other, as an agent would write them: each waits for the one before
 * to finish typing. Tool lines (real protocol events) appear at once, in order.
 */
let chatQueue: Promise<void> = Promise.resolve()

function chatList(): HTMLElement {
  return $("c-msgs")
}

/** Shows a queued line and keeps the box on the newest line, unless the visitor scrolled up. */
function reveal(item: HTMLElement) {
  const list = chatList()
  const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 64
  item.hidden = false
  if (follow) list.scrollTop = list.scrollHeight
}

function plainText(markup: string): string {
  const scratch = document.createElement("span")
  scratch.innerHTML = markup
  return scratch.textContent ?? ""
}

function typeInto(item: HTMLElement, node: HTMLElement, markup: string, polite: boolean) {
  chatQueue = chatQueue.then(
    () =>
      new Promise<void>((resolve) => {
        if (!item.isConnected) return resolve()
        reveal(item)
        const done = () => {
          node.innerHTML = markup
          node.classList.remove("c-typing")
          item.dataset.done = "1"
          if (polite) announce(`Sua IA: ${node.textContent ?? ""}`)
          chatList().scrollTop = chatList().scrollHeight
          resolve()
        }
        if (reducedMotion()) return done()
        const plain = plainText(markup)
        // About 40 frames per line, whatever its length: fast enough to keep up with the run.
        const stride = Math.max(1, Math.ceil(plain.length / 40))
        let shown = 0
        node.classList.add("c-typing")
        const tick = () => {
          if (!item.isConnected) return resolve()
          shown = Math.min(plain.length, shown + stride)
          node.textContent = plain.slice(0, shown)
          if (shown < plain.length) setTimeout(tick, 16)
          else done()
        }
        tick()
      }),
  )
}

function appendLine(item: HTMLElement) {
  $("c-empty").hidden = true
  item.hidden = true
  const list = chatList()
  list.append(item)
  // Long runs: the oldest lines go, the conversation stays readable.
  while (list.children.length > 40) list.children[1]?.remove()
}

function say(who: "voce" | "ia", markup: string, polite = who === "ia"): HTMLElement {
  const item = el("li", { class: `c-msg ${who === "ia" ? "ai" : "me"}` })
  const name = el("span", { class: "c-who" }, who === "ia" ? "Sua IA" : "Você")
  const text = el("span", { class: "c-text" })
  item.append(name, text)
  appendLine(item)
  typeInto(item, text, markup, polite)
  return item
}

/** A tool call the agent made, drawn from a real protocol event. */
function tool(markup: string): HTMLElement {
  const item = el("li", { class: "c-msg tool" })
  const name = el("span", { class: "c-who" }, "Ferramenta · p-x402")
  const text = el("span", { class: "c-text" })
  text.innerHTML = markup
  item.append(name, text)
  appendLine(item)
  chatQueue = chatQueue.then(() => {
    if (item.isConnected) reveal(item)
  })
  return item
}

function clearChat() {
  chat.above = undefined
  chat.alerts = 0
  chat.alert = undefined
  chat.last = new Map()
  chat.calls = undefined
  chatQueue = Promise.resolve()
  const empty = $("c-empty")
  empty.hidden = false
  chatList().replaceChildren(empty)
  $("c-live").hidden = true
}

function openingLines(resumed: boolean) {
  say("voce", SCENARIO_ASK[credit.scenario], false)
  say(
    "ia",
    resumed
      ? "A página recarregou. Sigo no mesmo pedido, com o mesmo saldo na API."
      : SCENARIO_PLAN[credit.scenario],
  )
  if (!resumed) {
    tool(
      `consultar_cotacao → <b>GET /consulta?ativo=${credit.scenario === "acompanhar" ? "PETR4" : "…"}</b> (sem saldo ainda)`,
    )
  }
}

/** Reais, for a quote ("36,51"). */
function quoteBrl(preco: number): string {
  return brl(Math.round(preco * 100))
}

function quoteOf(ev: Ev): { ativo: string; preco: number } | undefined {
  const q = record(ev.cotacao)
  const preco = Number(q.preco)
  if (typeof q.ativo !== "string" || !Number.isFinite(preco)) return undefined
  return { ativo: q.ativo, preco }
}

function chatOnReceipt(ev: Ev) {
  if (ev.deposito !== undefined) {
    say(
      "ia",
      Number(ev.depositos) === 1
        ? `Depósito de ${brl(ev.deposito)} confirmado pelo PSP. Agora cada consulta só desconta ${brl(credit.price)} do saldo, <b>sem Pix novo</b>.`
        : `Recarga confirmada: já depositei ${brl(ev.depositado)} de ${brl(credit.limit)}. Sigo trabalhando.`,
    )
    // A new tool line counts the calls paid from this deposit.
    chat.calls = undefined
  }
  const quote = quoteOf(ev)
  if (!quote) return
  const price = quoteBrl(quote.preco)
  const name = escapeHtml(quote.ativo)
  chat.last.set(quote.ativo, quote.preco)
  if (credit.scenario === "acompanhar") {
    const above = quote.preco > WATCH_TARGET
    if (chat.above === undefined) {
      say(
        "ia",
        `${name} agora: <b>${price}</b>. ${above ? "Já está acima" : "Ainda abaixo"} de ${quoteBrl(WATCH_TARGET)}; sigo consultando.`,
      )
    } else if (above && !chat.above) {
      chat.alerts += 1
      const text = `Aviso: a ${name} passou de ${quoteBrl(WATCH_TARGET)}, está em <b>${price}</b>.${
        chat.alerts > 1 ? ` É a ${chat.alerts}ª vez hoje.` : ""
      } Continuo acompanhando.`
      // Nothing said since the last alert: update it instead of stacking copies.
      const last = chat.alert
      const node = last?.querySelector<HTMLElement>(".c-text")
      if (last && node && last.dataset.done === "1" && last === chatList().lastElementChild) {
        node.innerHTML = text
        announce(`Sua IA: ${node.textContent ?? ""}`)
      } else {
        chat.alert = say("ia", text)
      }
    }
    chat.above = above
  }
  // One tool line per deposit, updated on every paid call.
  const line = `consultar_cotacao → <b>GET /consulta?ativo=${name}</b> · <span class="t-ok">200</span> ${name} ${price} · voucher assinado · −${brl(credit.price)} · saldo <b>${brl(ev.saldo)}</b>`
  // The comparison shows each of its few calls on its own line.
  const calls =
    credit.scenario === "comparar" ? undefined : chat.calls?.querySelector<HTMLElement>(".c-text")
  if (calls) {
    calls.innerHTML = `${line} · <b>${plural(Number(ev.n), "consulta", "consultas")}</b>`
  } else {
    chat.calls = tool(`${line} · <b>${plural(Number(ev.n), "consulta", "consultas")}</b>`)
  }
}

function chatOnOffer(ev: Ev) {
  const topUp = ev.motivo === "credit_insufficient"
  tool(
    `consultar_cotacao → <b>GET /consulta</b> · <span class="t-due">402 Payment Required</span> · ${
      topUp ? "saldo acabou" : `${brl(credit.price)} por consulta`
    } · depósito de ${brl(ev.amount)} por Pix`,
  )
  if (!topUp) {
    say(
      "ia",
      `A API cobra ${brl(credit.price)} por consulta, e um Pix de ${brl(credit.price)} não existe (a tarifa do Pix custa mais que isso). Ela pede um depósito de ${brl(ev.amount)} que vira saldo. Preciso que você pague esse Pix.`,
    )
  } else if (ev.cabeNoLimite === false) {
    // The closing summary says why it stopped.
  } else if (credit.topUp === "auto") {
    say(
      "ia",
      `O saldo acabou. Você deixou eu recarregar sozinha até ${brl(credit.limit)}, então vou fazer outro Pix de ${brl(ev.amount)}.`,
    )
  } else {
    say(
      "ia",
      `O saldo acabou depois de ${plural(Number(ev.n) - 1, "consulta", "consultas")}. Posso recarregar ${brl(ev.amount)}? Sem o seu Pix, eu paro.`,
    )
  }
}

function chatOnEnd(
  ev: Ev,
  n: { deposits: number; deposited: number; calls: number; debited: number; balance: number },
) {
  $("c-live").hidden = true
  if (ev.status === "concluida" && credit.scenario === "comparar") {
    const quotes = [...chat.last.entries()].sort((a, b) => b[1] - a[1])
    const top = quotes[0]
    return `${quotes.map(([t, p]) => `${escapeHtml(t)} <b>${quoteBrl(p)}</b>`).join(" · ")}. ${
      top ? `A mais cara é a ${escapeHtml(top[0])}. ` : ""
    }Gastei <b>${brl(n.debited)}</b> em ${plural(n.calls, "consulta", "consultas")} e sobrou <b>${brl(n.balance)}</b> de saldo na API para a próxima vez.`
  }
  const stops: Record<string, string> = {
    limite: `Terminei: o saldo acabou e mais uma recarga passaria do limite de ${brl(credit.limit)}.`,
    recusada:
      n.deposits === 0
        ? "Não comecei: você não pagou o depósito."
        : "Parei: o saldo acabou e você não aprovou a recarga. Sem o seu Pix, eu não gasto.",
    expirada: "Terminei: o saldo acabou e a sua aprovação não chegou a tempo.",
    parada: "Parei, como você pediu.",
    reiniciada: "Parei porque a demo foi reiniciada.",
    desconectada: "Parei porque a página se desconectou.",
    maximo: "Parei no máximo de consultas desta demo.",
  }
  const why = stops[String(ev.status)] ?? "Parei por um erro."
  return n.calls > 0
    ? `${why} Fiz <b>${plural(n.calls, "consulta", "consultas")}</b>${
        chat.alerts > 0
          ? `, avisei ${plural(chat.alerts, "vez", "vezes")} que a PETR4 passou de ${quoteBrl(WATCH_TARGET)}`
          : ""
      } e gastei <b>${brl(n.debited)}</b>, com <b>${plural(n.deposits, "Pix", "Pix")}</b> de ${brl(credit.deposit)}. Sobrou ${brl(n.balance)} de saldo na API.`
    : `${why} Não fiz nenhuma consulta paga.`
}

function onCreditEvent(ev: Ev) {
  if (ev.type === "credito.inicio") {
    clearCredit()
    credit.runId = String(ev.runId)
    credit.running = true
    credit.topUp = ev.recarga === "auto" ? "auto" : "aprovar"
    credit.limit = Number(ev.limite)
    if (isScenario(ev.cenario)) credit.scenario = ev.cenario
    setCreditNow("A IA chama <code>GET /consulta</code> sem saldo.", "running")
    openingLines(false)
    renderCredit()
    return
  }
  if (ev.runId !== credit.runId) return
  switch (ev.type) {
    case "credito.oferta": {
      chatOnOffer(ev)
      const topUp = ev.motivo === "credit_insufficient"
      credit.offer = {
        amount: Number(ev.amount),
        brCode: typeof ev.brCode === "string" ? ev.brCode : "",
        expiresAt: typeof ev.expiresAt === "string" ? ev.expiresAt : "",
        chargeId: typeof ev.chargeId === "string" ? ev.chargeId : "",
        topUp,
      }
      creditLog(
        `<span class="c-st due">402</span> chamada ${Number(ev.n)}: ${
          topUp ? "crédito acabou, a API pede recarga" : "sem crédito, a API pede um depósito"
        } de ${brl(ev.amount)}`,
        [
          {
            label: "PAYMENT-REQUIRED",
            hint: "oferta de crédito",
            raw: String(ev.requisitos ?? ""),
            decoded: ev.requisitosDecodificados,
          },
        ],
      )
      if (topUp && ev.cabeNoLimite === false) {
        setCreditNow(
          `<b>402:</b> o saldo acabou e a próxima recarga passaria do limite de ${brl(credit.limit)}.`,
          "running",
        )
      } else if (topUp && credit.topUp === "auto") {
        setCreditNow(
          `<b>402:</b> o saldo acabou. A IA recarrega ${brl(ev.amount)} sozinha.`,
          "running",
        )
      } else if (!topUp) {
        setCreditNow(`<b>402:</b> a API pede um depósito de ${brl(ev.amount)} via Pix.`, "running")
      }
      break
    }
    case "credito.aguardando":
      showApproval(Date.parse(String(ev.expiraEm)), true)
      break
    case "credito.pix_enviado":
      // The payment panel stays up to show the PSP check; it closes once the Pix is confirmed.
      if (!pay.active) hideApproval()
      creditLog(
        `<span class="c-st sim">Pix simulado</span> a IA paga ${brl(ev.amount)} da conta fictícia`,
      )
      setCreditNow(`Pagando ${brl(ev.amount)} via Pix (<b>simulado</b>)…`, "running")
      break
    case "credito.pix_confirmado": {
      const coin = $("c-coin")
      coin.textContent = brl(ev.amount)
      coin.classList.remove("fly")
      void coin.offsetWidth
      coin.classList.add("fly")
      creditLog(`<span class="c-st paid">PSP</span> Pix de ${brl(ev.amount)} confirmado`)
      pay.confirmed = true
      pay.onConfirmed?.()
      break
    }
    case "credito.pedido": {
      credit.shownCalls = Number(ev.n)
      const decoded = record(ev.assinaturaDecodificada)
      const kind = record(decoded.payload).type === "deposit" ? "depósito + prova" : "prova Ed25519"
      creditLog(`chamada ${Number(ev.n)}: <code>GET /consulta</code> com ${kind}`, [
        {
          label: "PAYMENT-SIGNATURE",
          hint: kind,
          raw: String(ev.assinatura ?? ""),
          decoded: ev.assinaturaDecodificada,
        },
      ])
      break
    }
    case "credito.resposta": {
      const status = Number(ev.status)
      creditLog(
        `<span class="c-st ${status === 200 ? "paid" : "due"}">${status}</span> chamada ${Number(ev.n)}${
          status === 200 ? ": recibo com o débito e o saldo" : ""
        }`,
        ev.liquidacao
          ? [
              {
                label: "PAYMENT-RESPONSE",
                hint: "recibo",
                raw: String(ev.liquidacao),
                decoded: ev.liquidacaoDecodificada,
              },
            ]
          : [],
      )
      break
    }
    case "credito.recibo":
      chatOnReceipt(ev)
      credit.calls = Number(ev.n)
      credit.balance = Number(ev.saldo)
      credit.deposits = Number(ev.depositos)
      credit.deposited = Number(ev.depositado)
      if (ev.deposito !== undefined) {
        setCreditNow(
          `Depósito de ${brl(ev.deposito)} aplicado. Cada chamada desconta ${brl(credit.price)}, <b>sem Pix novo</b>.`,
          "running",
        )
      }
      break
    case "credito.fim":
      onCreditEnd(ev)
      break
  }
  renderCredit()
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * The payment panel after "Já paguei": sent, checking with the PSP, confirmed. Each state stays on
 * screen at least PAY_STEP_MS so it can be read; "confirmed" waits for the real PSP confirmation
 * (credito.pix_confirmado), never for a timer alone.
 */
const PAY_STEP_MS = 800
const pay: {
  active: boolean
  confirmed: boolean
  onConfirmed?: () => void
  /** Settles when the panel has closed (the chat and the end summary wait for it). */
  done: Promise<void>
} = { active: false, confirmed: false, done: Promise.resolve() }

function payStatus(text: string, tone: string) {
  const node = $("c-pay-status")
  node.textContent = text
  node.dataset.tone = tone
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, reducedMotion() ? 0 : ms))
}

function startPayFlow() {
  pay.active = true
  pay.confirmed = false
  const confirmed = new Promise<void>((resolve) => {
    pay.onConfirmed = resolve
  })
  pay.done = (async () => {
    payStatus("Pagamento enviado (simulado no sandbox)…", "sent")
    await sleep(PAY_STEP_MS)
    payStatus("Verificando com o PSP se o Pix caiu…", "check")
    await Promise.all([pay.confirmed ? undefined : confirmed, sleep(PAY_STEP_MS)])
    payStatus("✓ Pix confirmado pelo PSP", "ok")
    await sleep(PAY_STEP_MS * 1.5)
  })()
    .catch(() => undefined)
    .finally(() => {
      pay.active = false
      pay.onConfirmed = undefined
      hideApproval()
    })
  // The agent's next lines come after the panel closes, so the story reads in order.
  const closed = pay.done
  chatQueue = chatQueue.then(() => closed)
}

function hideApproval() {
  credit.waitingUntil = undefined
  $("c-ask").hidden = true
  $("c-ask-time").textContent = ""
  const exp = document.getElementById("c-pay-exp")
  if (exp) exp.textContent = ""
}

/** The agent waits for the visitor to pay a deposit: the Pix payment panel. */
function showApproval(until: number, focus: boolean) {
  credit.waitingUntil = until
  const offer = credit.offer
  const amount = offer?.amount ?? credit.deposit
  $("c-ask-time").textContent = ""
  $("c-ask-t").innerHTML = offer?.topUp
    ? `O saldo acabou. Para continuar, pague a recarga de <b>${brl(amount)}</b>.`
    : `A API de cotações pede um depósito de <b>${brl(amount)}</b>. Ele vira saldo para as consultas.`
  $("c-pay-qr").innerHTML = offer?.brCode ? qrSvg(offer.brCode) : ""
  $("c-pay-qr").hidden = !offer?.brCode
  const code = $<HTMLInputElement>("c-pay-code")
  code.value = offer?.brCode ?? ""
  const exp = el("p", { class: "hint", id: "c-pay-exp" })
  $("c-pay-kv").replaceChildren(
    kv([
      ["Valor", brl(amount)],
      ["Para", "API de cotações"],
      ["Cobrança", offer?.chargeId || "—"],
    ]),
    exp,
  )
  payStatus("Aguardando pagamento…", "wait")
  for (const id of ["c-approve", "c-refuse"]) $<HTMLButtonElement>(id).disabled = false
  $("c-approve").textContent = "Já paguei"
  $("c-ask").hidden = false
  setCreditNow(`<b>Esperando você:</b> pagar o Pix de ${brl(amount)}.`, "running")
  if (!focus) return
  selectTab("credito")
  announce(`Pagamento Pix de ${brl(amount)} para a API de cotações. Pague ou recuse.`)
  // After the agent's line that asks for it has been written.
  chatQueue = chatQueue.then(() => {
    $("c-approve").focus({ preventScroll: true })
    $("c-ask").scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
  })
}

function onCreditEnd(ev: Ev) {
  credit.running = false
  credit.waitingUntil = undefined
  // The summary comes after the payment panel and the agent's last lines.
  const runId = credit.runId
  void Promise.all([pay.done, chatQueue]).then(() => {
    if (credit.runId === runId) renderCreditEnd(ev)
  })
}

function renderCreditEnd(ev: Ev) {
  hideApproval()
  const statement = record(ev.extrato)
  const has = Object.keys(statement).length > 0
  const deposits = Number(has ? statement.depositos : ev.depositos)
  const deposited = Number(has ? statement.depositado : ev.depositado)
  const calls = Number(has ? statement.debitos : ev.chamadas)
  const debited = Number(has ? statement.debitado : ev.debitado)
  const balance = Number(has ? statement.saldo : ev.saldo)
  credit.calls = calls
  credit.balance = balance
  credit.deposits = deposits
  credit.deposited = deposited
  const why = CREDIT_ENDS[String(ev.status)] ?? CREDIT_ENDS.erro
  const tone =
    ev.status === "limite" || ev.status === "recusada" || ev.status === "concluida"
      ? "ok"
      : "expired"
  setCreditNow(`<b>Fim.</b> ${why}`, tone)
  const end = $("c-end")
  const summary = el("p", { class: "c-text" })
  summary.innerHTML = chatOnEnd(ev, { deposits, deposited, calls, debited, balance })
  end.replaceChildren(
    el("span", { class: "c-who" }, "Sua IA · resumo"),
    summary,
    el("h4", {}, "Extrato desta execução"),
    kv([
      ["Depósitos Pix", `${deposits} (${brl(deposited)})`],
      ["Consultas", String(calls)],
      ["Debitado", brl(debited)],
      ["Saldo na API", brl(balance)],
    ]),
  )
  const point = el("p", { class: "c-point" })
  if (credit.scenario === "comparar" && calls > 0) {
    point.innerHTML = `<b>Pagou ${brl(debited)} pelo que usou.</b> Sem cadastro, sem plano e sem franquia mínima: os ${brl(balance)} que sobraram ficam de saldo nesta API.`
  } else if (credit.scenario === "carteira" && ev.status === "recusada" && deposits > 0) {
    point.innerHTML = `<b>Você recusou, e a IA parou.</b> O limite de gasto está no SDK do comprador, não na boa vontade da IA: sem o seu Pix, ela não gasta nada além de ${brl(deposited)}.`
  } else if (deposits > 0 && calls > 0) {
    point.innerHTML = `<b>${plural(deposits, "taxa", "taxas")} de Pix</b> para ${plural(calls, "consulta", "consultas")}. Cobrando um Pix por consulta, ${calls === 1 ? "seria 1 taxa" : `seriam ${calls} taxas`}.`
  }
  if (point.innerHTML) end.append(point)
  if (has) end.append(el("p", { class: "hint" }, "Números do extrato do facilitador."))
  end.hidden = false
  announce(`Sua IA: ${summary.textContent ?? ""}`)
  // The Stop button the visitor may be on is hidden now.
  if (
    document.activeElement === document.body ||
    $("credit-stop").contains(document.activeElement)
  ) {
    requestAnimationFrame(() => $("credit-start").focus({ preventScroll: true }))
  }
}

function renderCredit() {
  if (!credit.enabled) return
  const start = $<HTMLButtonElement>("credit-start")
  const stop = $<HTMLButtonElement>("credit-stop")
  start.disabled = !state.ready || credit.running || creditStarting
  start.hidden = credit.running
  stop.hidden = !credit.running
  $<HTMLFieldSetElement>("credit-choice").disabled = credit.running
  const limit = credit.running ? credit.limit : SCENARIO_LIMIT[scenarioChoice()]
  $("credit-hint").textContent = !state.ready
    ? "Conectando à demo…"
    : credit.running
      ? "Cada depósito só acontece quando você paga o Pix."
      : `Depósito de ${brl(credit.deposit)} por vez, ${brl(credit.price)} por consulta. O Pix é de teste (sandbox).`
  $("c-limits").innerHTML =
    `Cada depósito é um Pix de ${brl(credit.deposit)} que você paga. A IA nunca passa de <b>${brl(limit)}</b> neste pedido. Cada consulta custa ${brl(credit.price)}.`
  $("c-calls").textContent = String(credit.calls)
  $("c-balance").textContent = brl(credit.balance)
  const bar = $("c-balance-bar")
  bar.style.transform = `scaleX(${Math.min(1, credit.balance / credit.deposit)})`
  bar.classList.toggle("low", credit.balance < credit.deposit * 0.2)
  $("c-credit-line").textContent = `Saldo nesta API: ${brl(credit.balance)}`
  $("c-deposit-label").textContent = `Depositado: ${brl(credit.deposited)} de ${brl(limit)}`
  const deposit = $("c-deposit-bar")
  deposit.style.transform = `scaleX(${Math.min(1, credit.deposited / limit)})`
  $("c-sub").textContent =
    credit.deposits === 0
      ? "Nenhum depósito ainda."
      : `${plural(credit.deposits, "depósito", "depósitos")} via Pix, ${plural(credit.calls, "consulta", "consultas")} sem Pix novo.`
  $("c-payer-balance").textContent = brl(state.balances.pagador)
  $("c-merchant-balance").textContent = brl(state.balances.recebedor)
}

/** Each request's spending limit, as the server sets it (agent.ts CREDIT_SCENARIOS). */
const SCENARIO_LIMIT: Record<Scenario, number> = {
  acompanhar: 1000,
  carteira: 1000,
  comparar: 500,
}

function scenarioChoice(): Scenario {
  const checked = document.querySelector<HTMLInputElement>('input[name="cenario"]:checked')
  return isScenario(checked?.value) ? checked.value : "acompanhar"
}

async function creditCommand(path: string, body: unknown) {
  try {
    const response = await api(path, body)
    if (response.ok) return true
    const { erro } = (await response.json().catch(() => ({}))) as { erro?: string }
    const retryAfter = Number(response.headers.get("retry-after")) || undefined
    notify(
      creditRefusal(erro ?? "", retryAfter) ??
        REFUSALS[erro ?? ""] ??
        `A demo recusou o pedido. Recarregue a página e tente de novo (código: ${erro ?? response.status}).`,
    )
  } catch {
    notify("Sem conexão com a demo. Verifique a internet e tente de novo.")
  }
  return false
}

$("tab-compra").addEventListener("click", () => selectTab("compra"))
$("tab-credito").addEventListener("click", () => selectTab("credito"))
window.addEventListener("hashchange", () => {
  if (credit.enabled && (location.hash === "#chamada" || location.hash === "#credito")) {
    selectTab(tabFromHash())
  }
})
$("tabs").addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  event.preventDefault()
  selectTab($("tab-compra").getAttribute("aria-selected") === "true" ? "credito" : "compra", true)
})
let creditStarting = false
$("credit-start").addEventListener("click", () => {
  creditStarting = true
  renderCredit()
  void creditCommand("/api/credito", { cenario: scenarioChoice() }).then((ok) => {
    creditStarting = false
    renderCredit()
    if (!ok) return
    requestAnimationFrame(() => {
      $("credit-stop").focus({ preventScroll: true })
      const top = $("c-chat").getBoundingClientRect().top
      if (top > window.innerHeight * 0.6) {
        $("c-chat").scrollIntoView({
          block: "start",
          behavior: reducedMotion() ? "auto" : "smooth",
        })
      }
    })
  })
})
$("credit-stop").addEventListener("click", () => void creditCommand("/api/credito/parar", {}))
// Same action as the footer's "Começar de novo", next to the controls a visitor is playing with.
$("credit-reset").addEventListener("click", () => $("reset").click())
$("c-approve").addEventListener("click", () => {
  for (const id of ["c-approve", "c-refuse"]) $<HTMLButtonElement>(id).disabled = true
  credit.waitingUntil = undefined
  $("c-ask-time").textContent = ""
  // Started before the request: the Pix events may arrive before its answer.
  startPayFlow()
  void creditCommand("/api/credito/aprovar", {}).then((ok) => {
    if (ok) {
      say("voce", "Paguei.", false)
      return
    }
    pay.onConfirmed?.()
    hideApproval()
  })
})
$("c-refuse").addEventListener("click", () => {
  hideApproval()
  void creditCommand("/api/credito/recusar", {}).then((ok) => {
    if (ok) say("voce", "Não vou pagar. Pode parar.", false)
  })
})
document.querySelectorAll<HTMLInputElement>('input[name="cenario"]').forEach((input) => {
  input.addEventListener("change", renderCredit)
})
$("c-pay-copy").addEventListener("click", () => {
  const code = $<HTMLInputElement>("c-pay-code").value
  if (!code) return
  void navigator.clipboard
    .writeText(code)
    .then(() => {
      $("c-pay-copy").textContent = "Copiado"
      setTimeout(() => {
        $("c-pay-copy").textContent = "Copiar"
      }, 1500)
    })
    .catch(() => undefined)
})

setInterval(() => {
  const exp = document.getElementById("c-pay-exp")
  const expiresAt = credit.offer?.expiresAt ? Date.parse(credit.offer.expiresAt) : Number.NaN
  if (exp && !$("c-ask").hidden && !pay.active && Number.isFinite(expiresAt)) {
    exp.textContent = `Cobrança Pix de teste · vence em ${countdown(expiresAt)}`
  }
  // No "the agent stops in…" countdown: a ready-made request waits long enough to narrate.
}, 250)

renderSpent()
renderStory()
renderTimeline()
renderControls()
void syncClock().then(connectEvents)
