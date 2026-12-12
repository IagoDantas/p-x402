// `bun run demo:web:smoke <address>`: checks a running demo end to end (health, the page, one
// purchase in each mode, the session reset, the webhook and admin routes refusing a caller without
// the secret). Read-only for other visitors unless DEMO_ADMIN_SECRET is set in the environment, in
// which case it also runs the admin reset, which clears every session. The secret is never printed.

const SESSION_HEADER = "x-px402-sessao"

export interface SmokeOptions {
  /** Origin of the demo, e.g. https://p-x402-demo.fly.dev. */
  base: string
  /** Runs POST /api/admin/reset with it. Unset: only checks that the route refuses no secret. */
  adminSecret?: string
  /** Fails unless /health reports this PSP (mock or abacatepay). */
  expectProvider?: string
  /** Per purchase. Default 90000. */
  timeoutMs?: number
  fetch?: (request: Request) => Promise<Response>
  log?: (line: string) => void
}

export interface SmokeResult {
  ok: boolean
  failures: string[]
}

interface SseMessage {
  event: string
  data: Record<string, unknown>
}

/** Reads one session's /api/eventos stream in the background. */
async function openEvents(
  fetcher: (request: Request) => Promise<Response>,
  base: string,
  session: string,
) {
  const abort = new AbortController()
  const response = await fetcher(
    new Request(`${base}/api/eventos?sessao=${session}`, { signal: abort.signal }),
  )
  if (response.status !== 200 || !response.body) {
    throw new Error(`/api/eventos answered ${response.status}`)
  }
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new Error("/api/eventos is not text/event-stream")
  }
  const messages: SseMessage[] = []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let ended = false
  void (async () => {
    let buffer = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let cut = buffer.indexOf("\n\n")
        while (cut !== -1) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (event && data) messages.push({ event, data: JSON.parse(data) })
          cut = buffer.indexOf("\n\n")
        }
      }
    } catch {
      // aborted
    } finally {
      ended = true
    }
  })()

  async function until(match: (m: SseMessage) => boolean, timeoutMs: number, what: string) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = messages.find(match)
      if (found) return found
      if (ended) throw new Error(`event stream closed while waiting for ${what}`)
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for ${what}; got ${messages.map((m) => m.event)}`)
      }
      await Bun.sleep(50)
    }
  }
  return { until, close: () => abort.abort() }
}

export async function runSmoke(options: SmokeOptions): Promise<SmokeResult> {
  const base = options.base.replace(/\/+$/, "")
  const fetcher = options.fetch ?? ((request: Request) => fetch(request))
  const log = options.log ?? console.log
  const timeoutMs = options.timeoutMs ?? 90_000
  const failures: string[] = []
  const session = `smoke_${crypto.randomUUID().replaceAll("-", "")}`

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetcher(
      new Request(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", [SESSION_HEADER]: session, ...headers },
        body: JSON.stringify(body),
      }),
    )

  async function check(name: string, fn: () => Promise<string | undefined>) {
    const started = Date.now()
    try {
      const detail = await fn()
      log(`ok     ${name} (${Date.now() - started} ms)${detail ? ` ${detail}` : ""}`)
    } catch (error) {
      failures.push(name)
      log(`FALHOU ${name}: ${(error as Error).message}`)
    }
  }

  function expectStatus(response: Response, status: number, what: string) {
    if (response.status !== status) {
      throw new Error(`${what} answered ${response.status}, expected ${status}`)
    }
  }

  await check("GET /health", async () => {
    const response = await fetcher(new Request(`${base}/health`))
    expectStatus(response, 200, "/health")
    const body = (await response.json()) as Record<string, unknown>
    if (body.ok !== true) throw new Error(`ok is ${String(body.ok)}`)
    if (options.expectProvider && body.provider !== options.expectProvider) {
      throw new Error(`provider is ${String(body.provider)}, expected ${options.expectProvider}`)
    }
    return `provider=${String(body.provider)} store=${String(body.store)}`
  })

  await check("GET / (página)", async () => {
    const response = await fetcher(new Request(`${base}/`))
    expectStatus(response, 200, "/")
    if (!response.headers.get("content-type")?.includes("text/html")) {
      throw new Error("/ is not HTML")
    }
    await response.arrayBuffer()
    return undefined
  })

  await check("GET /facilitator/supported", async () => {
    const response = await fetcher(new Request(`${base}/facilitator/supported`))
    expectStatus(response, 200, "/facilitator/supported")
    await response.arrayBuffer()
    return undefined
  })

  let events: Awaited<ReturnType<typeof openEvents>> | undefined
  await check("SSE /api/eventos", async () => {
    events = await openEvents(fetcher, base, session)
    await events.until((m) => m.event === "estado", 10_000, "the first estado")
    return undefined
  })

  const finished = async (runId: unknown) => {
    if (!events) throw new Error("no event stream")
    const end = await events.until(
      (m) => m.event === "compra.fim" && m.data.runId === runId,
      timeoutMs,
      "compra.fim",
    )
    if (end.data.status !== "ok") {
      throw new Error(`run ended ${String(end.data.status)} ${JSON.stringify(end.data.erro)}`)
    }
    return `em ${Math.round(Number(end.data.totalMs))} ms`
  }

  await check("compra em um clique", async () => {
    const response = await post("/api/compras", {})
    expectStatus(response, 202, "POST /api/compras")
    return finished(((await response.json()) as { runId: unknown }).runId)
  })

  await check("compra passo a passo", async () => {
    if (!events) throw new Error("no event stream")
    const stream = events
    const ask = await post("/api/passos", { acao: "pedir" })
    expectStatus(ask, 202, "pedir")
    const runId = ((await ask.json()) as { runId: unknown }).runId
    for (const acao of ["pagar", "tentar"]) {
      await stream.until(
        (m) => m.event === "aguardando" && m.data.runId === runId && m.data.acao === acao,
        timeoutMs,
        `aguardando ${acao}`,
      )
      expectStatus(await post("/api/passos", { acao }), 202, acao)
    }
    return finished(runId)
  })

  await check("reenvio do mesmo comprovante é recusado", async () => {
    if (!events) throw new Error("no event stream")
    const response = await post("/api/passos", { acao: "reusar" })
    expectStatus(response, 202, "reusar")
    const runId = ((await response.json()) as { runId: unknown }).runId
    const end = await events.until(
      (m) => m.event === "compra.fim" && m.data.runId === runId,
      timeoutMs,
      "compra.fim do reenvio",
    )
    const code = (end.data.erro as { code?: unknown } | undefined)?.code
    if (end.data.status !== "recusada" || code !== "charge_already_consumed") {
      throw new Error(`reuse ended ${String(end.data.status)} ${String(code)}`)
    }
    return "402 charge_already_consumed"
  })

  events?.close()

  await check("reiniciar a sessão", async () => {
    expectStatus(await post("/api/sessao/reiniciar", {}), 200, "POST /api/sessao/reiniciar")
    return undefined
  })

  await check("webhook sem segredo responde 401", async () => {
    const response = await post("/facilitator/webhooks/pix", {})
    if (response.status === 404) {
      throw new Error("404: the webhook route is off (ABACATEPAY_WEBHOOK_SECRET not set?)")
    }
    expectStatus(response, 401, "POST /facilitator/webhooks/pix")
    return undefined
  })

  await check("reset admin sem segredo responde 401", async () => {
    const response = await post("/api/admin/reset", {})
    if (response.status === 404) {
      throw new Error("404: the admin reset is off (DEMO_ADMIN_SECRET not set on the server)")
    }
    expectStatus(response, 401, "POST /api/admin/reset")
    return undefined
  })

  if (options.adminSecret) {
    await check("reset admin com segredo", async () => {
      const response = await post(
        "/api/admin/reset",
        {},
        { authorization: `Bearer ${options.adminSecret}` },
      )
      expectStatus(response, 200, "POST /api/admin/reset")
      const body = (await response.json()) as Record<string, unknown>
      return `sessões=${String(body.sessions ?? "?")}`
    })
  } else {
    log("pulado reset admin com segredo (DEMO_ADMIN_SECRET não está no ambiente)")
  }

  log(failures.length === 0 ? "SMOKE OK" : `SMOKE FALHOU: ${failures.join(", ")}`)
  return { ok: failures.length === 0, failures }
}

if (import.meta.main) {
  const base = Bun.argv[2] ?? Bun.env.DEMO_URL
  if (!base || !URL.canParse(base)) {
    console.error("uso: bun run demo:web:smoke https://p-x402-demo.fly.dev [mock|abacatepay]")
    process.exit(2)
  }
  const adminSecret = Bun.env.DEMO_ADMIN_SECRET?.trim()
  const expectProvider = Bun.argv[3]
  const result = await runSmoke({
    base,
    ...(adminSecret ? { adminSecret } : {}),
    ...(expectProvider ? { expectProvider } : {}),
  })
  process.exit(result.ok ? 0 : 1)
}
