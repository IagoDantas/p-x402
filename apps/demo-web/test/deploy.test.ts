import { afterAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { createMockPixProvider } from "@p-x402/psp"
import { createDemoWeb } from "../src/app"
import { readConfig } from "../src/config"
import { runSmoke } from "../src/smoke"

const ROOT = join(import.meta.dir, "..", "..", "..")
const read = (path: string) => Bun.file(join(ROOT, path)).text()

interface FlyToml {
  env: Record<string, string>
  mounts: { source: string; destination: string }[]
  http_service: {
    internal_port: number
    auto_stop_machines: string | boolean
    min_machines_running: number
    concurrency?: { type: string; soft_limit: number; hard_limit: number }
    checks: { path: string; method: string }[]
  }
}

describe("deploy files", () => {
  test("the Dockerfile copies every workspace's manifest, so bun install finds them all", async () => {
    const dockerfile = await read("apps/demo-web/Dockerfile")
    const copies = [...dockerfile.matchAll(/^COPY\s+(\S+)\s+\S+$/gm)].map((m) => m[1])
    const { workspaces } = JSON.parse(await read("package.json")) as { workspaces: string[] }
    for (const workspace of workspaces) {
      const dir = workspace.replace(/\/\*$/, "")
      expect(
        copies.includes(dir) || copies.includes(`${workspace}/package.json`),
        `Dockerfile does not copy workspace ${workspace}`,
      ).toBe(true)
      // .dockerignore must not drop it either.
      const ignored = (await read(".dockerignore")).split("\n").map((line) => line.trim())
      expect(ignored).not.toContain(dir)
    }
  })

  test(".dockerignore keeps secrets and local databases out of the image", async () => {
    const ignored = (await read(".dockerignore")).split("\n").map((line) => line.trim())
    for (const entry of [".env", ".env.*", "*.sqlite", "**/node_modules"]) {
      expect(ignored).toContain(entry)
    }
  })

  test("fly.toml agrees with the Dockerfile and the service's config", async () => {
    const fly = Bun.TOML.parse(await read("apps/demo-web/fly.toml")) as unknown as FlyToml
    const dockerfile = await read("apps/demo-web/Dockerfile")
    const port = fly.http_service.internal_port
    expect(fly.env.DEMO_WEB_PORT).toBe(String(port))
    expect(dockerfile).toContain(`ENV DEMO_WEB_PORT=${port}`)
    expect(dockerfile).toContain(`EXPOSE ${port}`)

    // The SQLite file is on the volume, so charges survive a restart or a deploy.
    const mount = fly.mounts[0]
    expect(fly.mounts).toHaveLength(1)
    expect(fly.env.PX402_DB_PATH?.startsWith(`${mount?.destination}/`)).toBe(true)

    // Always on, and room for many open pages (each holds one SSE request).
    expect(fly.http_service.auto_stop_machines).toBe("off")
    expect(fly.http_service.min_machines_running).toBe(1)
    expect(fly.http_service.concurrency?.type).toBe("requests")
    expect(fly.http_service.concurrency?.hard_limit).toBeGreaterThanOrEqual(200)
    expect(fly.http_service.checks.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /health"])

    // The [env] block alone is a valid config: the mock PSP, Fly's client IP header.
    const config = readConfig(fly.env)
    expect(config.port).toBe(port)
    expect(config.provider).toBe("mock")
    expect(config.clientIpHeader).toBe("fly-client-ip")
    expect(config.dbPath).toBe(fly.env.PX402_DB_PATH)
    expect(config.resetUtcHour).toBe(7)
    expect(readConfig({ ...fly.env, ABACATEPAY_API_KEY: "k" }).provider).toBe("abacatepay")
    expect(
      readConfig({ ...fly.env, ABACATEPAY_API_KEY: "k", PX402_PROVIDER: "mock" }).provider,
    ).toBe("mock")
  })
})

describe("smoke script", () => {
  const admin = "s".repeat(40)
  const mock = createMockPixProvider()
  const demo = createDemoWeb({ provider: mock, adminSecret: admin, heartbeatMs: 50 })
  mock.setWebhookSink((request) => demo.facilitatorFetch(request))
  const page = new Response("<!doctype html><title>p-x402</title>", {
    headers: { "content-type": "text/html; charset=utf-8" },
  })
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    routes: { "/": () => page.clone() },
    fetch: demo.app.fetch,
  })
  const base = server.url.origin
  afterAll(() => server.stop(true))

  test("passes against a running demo, admin reset included", async () => {
    const lines: string[] = []
    const result = await runSmoke({
      base,
      adminSecret: admin,
      expectProvider: "mock",
      timeoutMs: 10_000,
      log: (line) => lines.push(line),
    })
    expect(result.failures).toEqual([])
    expect(lines.at(-1)).toBe("SMOKE OK")
    expect(lines.join("\n")).not.toContain(admin)
  })

  test("fails on the wrong PSP and on a server without the admin secret", async () => {
    const result = await runSmoke({
      base,
      expectProvider: "abacatepay",
      timeoutMs: 10_000,
      log: () => undefined,
    })
    expect(result.failures).toEqual(["GET /health"])

    const bare = createDemoWeb({ provider: createMockPixProvider() })
    const result2 = await runSmoke({
      base: "http://demo.test",
      fetch: async (request) => bare.app.fetch(request),
      timeoutMs: 100,
      log: () => undefined,
    })
    expect(result2.failures).toContain("reset admin sem segredo responde 401")
  })
})
