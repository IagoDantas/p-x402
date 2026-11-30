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
  compra_em_andamento: "Espere a compra em andamento terminar e tente de novo.",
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
  if (ev.type === "estado") return onSnapshot(ev)
  if (ev.type === "reiniciado") {
    clearLocal()
    announce("A demo foi reiniciada. Os saldos voltaram ao início.")
    notify("A demo foi reiniciada. Os saldos voltaram ao início.", "ok")
    return
  }
  if (ev.type === "saldos") {
    setBalances(ev.saldos as typeof state.balances, true)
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
  const live = new Set(((ev.compras as { runId: string }[] | undefined) ?? []).map((c) => c.runId))
  for (const run of state.runs) {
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
      requiredSummary(s.asked.decoded),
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

function requiredSummary(decoded: unknown): HTMLElement {
  const accepted = record((record(decoded).accepts as unknown[] | undefined)?.[0])
  const rows: [string, string][] = [
    ["valor", `${String(accepted.amount ?? "")} centavos (${brl(accepted.amount)})`],
    ["rede", String(accepted.network ?? "")],
    ["recebedor", `${String(accepted.payTo ?? "")} (a API de relatórios)`],
  ]
  return kv(rows)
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
      "“Ver a compra” roda tudo sozinho, em menos de um segundo. “Passo a passo” pausa antes do pagamento e antes da entrega, para você clicar."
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

renderSpent()
renderStory()
renderTimeline()
renderControls()
void syncClock().then(connectEvents)
