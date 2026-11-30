// Shared by the credit tests: the same setup and SSE reader as app.test.ts.
import { expect } from "bun:test"
import { createMockPixProvider } from "@p-x402/psp"
import { createDemoWeb, type DemoWebOptions } from "../src/app"

export const ORIGIN = "http://demo.test"
export const ADMIN = "a".repeat(40)

export function sessionId() {
  return `sessao_${crypto.randomUUID().replaceAll("-", "")}`
}

export function setup(options: Partial<DemoWebOptions> = {}) {
  // A random charge id prefix, as index.ts uses, so two setups can share one SQLite file.
  const mock = createMockPixProvider({
    idPrefix: `pix_char_mock_${crypto.randomUUID().slice(0, 8)}_`,
  })
  const demo = createDemoWeb({ provider: mock, heartbeatMs: 20, ...options })
  mock.setWebhookSink((request) => demo.facilitatorFetch(request))
  const fetch = async (request: Request) => demo.app.fetch(request)
  const post = (path: string, session: string, body: unknown = {}, headers: HeadersInit = {}) =>
    fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-px402-sessao": session, ...headers },
        body: JSON.stringify(body),
      }),
    )
  return { mock, demo, fetch, post }
}

export interface SseMessage {
  event: string
  data: Record<string, unknown>
}

/** Opens /api/eventos for a session and collects messages. */
export async function openEvents(fetch: (request: Request) => Promise<Response>, session: string) {
  const response = await fetch(new Request(`${ORIGIN}/api/eventos?sessao=${session}`))
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toContain("text/event-stream")
  if (!response.body) throw new Error("no body")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const messages: SseMessage[] = []
  let buffer = ""
  let raw = ""
  let comments = 0
  let reading: Promise<void> | undefined

  async function pump() {
    const { value, done } = await reader.read()
    if (done) throw new Error("stream ended")
    const text = decoder.decode(value, { stream: true })
    raw += text
    buffer += text
    let cut = buffer.indexOf("\n\n")
    while (cut !== -1) {
      const block = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      if (block.startsWith(":")) comments++
      const event = /^event: (.*)$/m.exec(block)?.[1]
      const data = /^data: (.*)$/m.exec(block)?.[1]
      if (event && data) messages.push({ event, data: JSON.parse(data) })
      cut = buffer.indexOf("\n\n")
    }
  }

  async function until(done: (all: SseMessage[]) => boolean, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    while (!done(messages)) {
      if (Date.now() > deadline) throw new Error(`timeout; got ${messages.map((m) => m.event)}`)
      reading ??= pump().finally(() => {
        reading = undefined
      })
      await Promise.race([reading, Bun.sleep(20)])
    }
    return messages
  }

  return {
    messages,
    until,
    raw: () => raw,
    comments: () => comments,
    close: () => reader.cancel(),
  }
}

export const has =
  (type: string, extra: (m: SseMessage) => boolean = () => true) =>
  (all: SseMessage[]) =>
    all.some((m) => m.event === type && extra(m))

export const count = (type: string, n: number) => (all: SseMessage[]) =>
  all.filter((m) => m.event === type).length >= n
