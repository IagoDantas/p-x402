import { createFacilitator } from "./app"
import { ConfigError, type FacilitatorConfig, loadConfig } from "./config"
import type { ChargeStore, CreditLedger } from "./store"
import { bunSqliteStore } from "./stores/bun-sqlite"
import { memoryStore } from "./stores/memory"

const red = (s: string) => `\x1b[1;41;97m${s}\x1b[0m`

function main() {
  let config: FacilitatorConfig
  try {
    config = loadConfig(Bun.env)
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`facilitator: ${error.message}`)
      process.exit(1)
    }
    throw error
  }
  for (const warning of config.warnings) console.warn(`facilitator: ${warning}`)

  const store: ChargeStore & CreditLedger = config.dbPath
    ? bunSqliteStore(config.dbPath)
    : memoryStore()
  const app = createFacilitator({
    provider: config.provider,
    store,
    merchants: [config.merchant],
    devSimulate: config.devSimulate,
    ...(config.credit ? { credit: {} } : {}),
    ...(config.chargeTtlSeconds !== undefined ? { chargeTtlSeconds: config.chargeTtlSeconds } : {}),
  })
  // Simulated payments deliver their webhook straight to this app.
  config.mock?.setWebhookSink((request) => Promise.resolve(app.fetch(request)))
  const server = Bun.serve({ port: config.port, fetch: app.fetch })
  if (config.realMoney) {
    console.log(red(" REAL MONEY — AbacatePay production key, simulated payments disabled "))
  }
  console.log(`p-x402 facilitator (${config.provider.name}) on http://localhost:${server.port}`)
}

if (import.meta.main) main()
