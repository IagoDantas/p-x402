import { createAbacatePayProvider, createMockPixProvider, type PixProvider } from "@p-x402/psp"

/** AbacatePay test (dev mode) keys start with this. */
export const ABACATEPAY_TEST_KEY_PREFIX = "abc_dev_"
/** AbacatePay production keys start with this (docs: comecar/chaves-de-api). */
export const ABACATEPAY_PROD_KEY_PREFIX = "abc_prod_"

export type Env = Record<string, string | undefined>

export interface FacilitatorConfig {
  port: number
  /** True only with PX402_REAL_MONEY=1, after every real-money check passed. */
  realMoney: boolean
  provider: PixProvider
  /** Set for the mock provider: wires its simulated webhooks to the app. */
  mock?: ReturnType<typeof createMockPixProvider>
  merchant: { id: string; token: string; payTo: string }
  devSimulate: boolean
  /** PX402_CREDIT=1 turns on prepaid credit (/credit/*). */
  credit: boolean
  dbPath?: string
  chargeTtlSeconds?: number
  warnings: string[]
}

/** A configuration the facilitator refuses to start with. Messages never contain secrets. */
export class ConfigError extends Error {}

function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

/** The placeholder in .env.example. A facilitator never runs with it. */
export const PLACEHOLDER_MERCHANT_TOKEN = "change-me-long-random-token"
/** Shortest merchant token a real-money run accepts; shorter ones only warn in test mode. */
export const MIN_MERCHANT_TOKEN_LENGTH = 16

function required(env: Env, name: string): string {
  const value = read(env, name)
  if (!value) throw new ConfigError(`${name} is required`)
  return value
}

/**
 * Reads the facilitator configuration from the environment.
 *
 * PX402_REAL_MONEY=1 is the only way to run against a production PSP key, and it refuses anything
 * that could fake a payment: the mock provider (explicit or by default), PX402_DEV_SIMULATE, any key
 * that is not a production key, and a run without PX402_DB_PATH (a paid charge must survive a restart). The provider it
 * returns has no simulatePayment at all.
 */
export function loadConfig(env: Env): FacilitatorConfig {
  const warnings: string[] = []
  const realMoneyFlag = read(env, "PX402_REAL_MONEY")
  if (realMoneyFlag !== undefined && realMoneyFlag !== "1" && realMoneyFlag !== "0") {
    throw new ConfigError("PX402_REAL_MONEY must be 1 or 0")
  }
  const realMoney = realMoneyFlag === "1"
  const creditFlag = read(env, "PX402_CREDIT")
  if (creditFlag !== undefined && creditFlag !== "1" && creditFlag !== "0") {
    throw new ConfigError("PX402_CREDIT must be 1 or 0")
  }
  const credit = creditFlag === "1"
  const port = Number(read(env, "PORT") ?? "4020")
  const providerName = read(env, "PX402_PROVIDER") ?? (realMoney ? undefined : "mock")
  const devSimulate = read(env, "PX402_DEV_SIMULATE") === "1"
  const merchantId = read(env, "PX402_MERCHANT_ID") ?? "loja1"
  const merchant = {
    id: merchantId,
    token: required(env, "PX402_MERCHANT_TOKEN"),
    payTo: read(env, "PX402_PAY_TO") ?? merchantId,
  }
  if (merchant.token === PLACEHOLDER_MERCHANT_TOKEN) {
    throw new ConfigError(
      "PX402_MERCHANT_TOKEN is still the .env.example placeholder; set a random one (openssl rand -hex 32)",
    )
  }
  const shortToken = merchant.token.length < MIN_MERCHANT_TOKEN_LENGTH
  const dbPath = read(env, "PX402_DB_PATH")

  let chargeTtlSeconds: number | undefined
  const ttl = read(env, "PX402_CHARGE_TTL_SECONDS")
  if (ttl !== undefined) {
    chargeTtlSeconds = Number(ttl)
    if (!Number.isInteger(chargeTtlSeconds) || chargeTtlSeconds < 1 || chargeTtlSeconds > 3600) {
      throw new ConfigError("PX402_CHARGE_TTL_SECONDS must be an integer from 1 to 3600")
    }
  }

  if (realMoney) {
    if (providerName !== "abacatepay") {
      throw new ConfigError("PX402_REAL_MONEY=1 needs PX402_PROVIDER=abacatepay")
    }
    if (devSimulate) throw new ConfigError("PX402_REAL_MONEY=1 cannot run with PX402_DEV_SIMULATE")
    if (!dbPath) throw new ConfigError("PX402_REAL_MONEY=1 needs PX402_DB_PATH")
    if (shortToken) {
      throw new ConfigError(
        `PX402_REAL_MONEY=1 needs a PX402_MERCHANT_TOKEN of at least ${MIN_MERCHANT_TOKEN_LENGTH} characters`,
      )
    }
  } else if (shortToken) {
    warnings.push(
      `PX402_MERCHANT_TOKEN is shorter than ${MIN_MERCHANT_TOKEN_LENGTH} characters; fine on localhost, use openssl rand -hex 32 anywhere else`,
    )
  }

  const base = { port, realMoney, merchant, devSimulate, credit, warnings }
  const extras = {
    ...(dbPath ? { dbPath } : {}),
    ...(chargeTtlSeconds !== undefined ? { chargeTtlSeconds } : {}),
  }

  if (providerName === "abacatepay") {
    const apiKey = required(env, "ABACATEPAY_API_KEY")
    const isTestKey = apiKey.startsWith(ABACATEPAY_TEST_KEY_PREFIX)
    if (realMoney && !apiKey.startsWith(ABACATEPAY_PROD_KEY_PREFIX)) {
      throw new ConfigError(
        `PX402_REAL_MONEY=1 needs a production key (${ABACATEPAY_PROD_KEY_PREFIX}…)`,
      )
    }
    if (!realMoney && !isTestKey) {
      warnings.push(
        `ABACATEPAY_API_KEY does not start with ${ABACATEPAY_TEST_KEY_PREFIX}: it may be a production key; set PX402_REAL_MONEY=1 for a real-money run`,
      )
    }
    const webhookSecret = read(env, "ABACATEPAY_WEBHOOK_SECRET")
    if (!webhookSecret) {
      warnings.push(
        "ABACATEPAY_WEBHOOK_SECRET not set; /webhooks/pix is disabled (payment is confirmed by polling the PSP)",
      )
    }
    const abacatepay = createAbacatePayProvider({
      apiKey,
      ...(webhookSecret ? { webhookSecret } : {}),
    })
    let provider: PixProvider = abacatepay
    if (realMoney) {
      // No simulated payments in a real-money run, not even behind a flag.
      const { simulatePayment: _dropped, ...withoutSimulate } = abacatepay
      provider = withoutSimulate
    }
    if (!dbPath) warnings.push("PX402_DB_PATH not set; charges are kept in memory only")
    if (devSimulate)
      warnings.push("PX402_DEV_SIMULATE=1, the merchant token can mark charges as paid")
    return { ...base, provider, ...extras }
  }

  if (providerName === "mock") {
    // A per-process prefix keeps charge ids unique across restarts when PX402_DB_PATH persists them.
    const mock = createMockPixProvider({
      idPrefix: `pix_char_mock_${crypto.randomUUID().slice(0, 8)}_`,
    })
    if (!dbPath) warnings.push("PX402_DB_PATH not set; charges are kept in memory only")
    if (devSimulate)
      warnings.push("PX402_DEV_SIMULATE=1, the merchant token can mark charges as paid")
    return { ...base, provider: mock, mock, ...extras }
  }

  throw new ConfigError(`unknown PX402_PROVIDER ${providerName}`)
}
