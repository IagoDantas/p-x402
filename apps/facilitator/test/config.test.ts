import { describe, expect, test } from "bun:test"
import { createFacilitator } from "../src/app"
import { ConfigError, loadConfig } from "../src/config"
import { memoryStore } from "../src/stores/memory"

const PROD_KEY = "abc_prod_FAKEKEY000"
const TEST_KEY = "abc_dev_FAKEKEY000"

const real = {
  PX402_REAL_MONEY: "1",
  PX402_PROVIDER: "abacatepay",
  ABACATEPAY_API_KEY: PROD_KEY,
  PX402_MERCHANT_TOKEN: "tok-real-money-test-0001",
  PX402_DB_PATH: "/tmp/px402-real.sqlite",
}

function refusal(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env)
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    expect(message).not.toContain("FAKEKEY")
    return message
  }
  throw new Error("expected loadConfig to refuse")
}

describe("loadConfig, real money", () => {
  test("accepts abacatepay with a production key and drops simulatePayment", () => {
    const config = loadConfig(real)
    expect(config.realMoney).toBe(true)
    expect(config.provider.name).toBe("abacatepay")
    expect(config.provider.simulatePayment).toBeUndefined()
    expect(config.devSimulate).toBe(false)
    expect(config.mock).toBeUndefined()
  })

  test("the dev simulate route is gone even if the app is built with devSimulate", async () => {
    const config = loadConfig(real)
    const app = createFacilitator({
      provider: config.provider,
      store: memoryStore(),
      merchants: [config.merchant],
      devSimulate: true,
    })
    const response = await app.fetch(
      new Request("http://f.test/dev/charges/pix_char_1/simulate-payment", { method: "POST" }),
    )
    expect(response.status).toBe(404)
  })

  test("never falls back to the mock when PX402_PROVIDER is missing", () => {
    expect(refusal({ ...real, PX402_PROVIDER: undefined })).toContain("PX402_PROVIDER=abacatepay")
  })

  test("refuses the mock provider", () => {
    expect(refusal({ ...real, PX402_PROVIDER: "mock" })).toContain("PX402_PROVIDER=abacatepay")
  })

  test("refuses PX402_DEV_SIMULATE", () => {
    expect(refusal({ ...real, PX402_DEV_SIMULATE: "1" })).toContain("PX402_DEV_SIMULATE")
  })

  test("refuses a test key", () => {
    expect(refusal({ ...real, ABACATEPAY_API_KEY: TEST_KEY })).toContain("production key")
  })

  test("refuses a key of unknown kind", () => {
    expect(refusal({ ...real, ABACATEPAY_API_KEY: "sk_FAKEKEY" })).toContain("production key")
  })

  test("refuses a missing key without echoing anything", () => {
    expect(refusal({ ...real, ABACATEPAY_API_KEY: undefined })).toContain("ABACATEPAY_API_KEY")
  })

  test("needs PX402_DB_PATH so a paid charge survives a restart", () => {
    expect(refusal({ ...real, PX402_DB_PATH: undefined })).toContain("PX402_DB_PATH")
  })

  test("refuses a merchant token shorter than 16 characters", () => {
    expect(refusal({ ...real, PX402_MERCHANT_TOKEN: "tok-local" })).toContain("16 characters")
  })

  test("rejects values of PX402_REAL_MONEY other than 1 or 0", () => {
    expect(refusal({ ...real, PX402_REAL_MONEY: "yes" })).toContain("PX402_REAL_MONEY")
  })
})

describe("loadConfig, test mode", () => {
  const base = { PX402_MERCHANT_TOKEN: "t" }

  test("defaults to the mock provider", () => {
    const config = loadConfig(base)
    expect(config.realMoney).toBe(false)
    expect(config.provider.name).toBe("mock")
    expect(config.mock).toBeDefined()
  })

  test("abacatepay with a test key keeps simulatePayment", () => {
    const config = loadConfig({
      ...base,
      PX402_PROVIDER: "abacatepay",
      ABACATEPAY_API_KEY: TEST_KEY,
    })
    expect(config.provider.simulatePayment).toBeDefined()
    expect(config.warnings.join("\n")).not.toContain("production key")
  })

  test("warns when a non-test key is used without PX402_REAL_MONEY", () => {
    const config = loadConfig({
      ...base,
      PX402_PROVIDER: "abacatepay",
      ABACATEPAY_API_KEY: PROD_KEY,
    })
    const warnings = config.warnings.join("\n")
    expect(warnings).toContain("PX402_REAL_MONEY=1")
    expect(warnings).not.toContain("FAKEKEY")
  })

  test("reads PX402_CHARGE_TTL_SECONDS and rejects bad values", () => {
    expect(loadConfig({ ...base, PX402_CHARGE_TTL_SECONDS: "600" }).chargeTtlSeconds).toBe(600)
    expect(refusal({ ...base, PX402_CHARGE_TTL_SECONDS: "10m" })).toContain(
      "PX402_CHARGE_TTL_SECONDS",
    )
  })

  test("needs a merchant token", () => {
    expect(refusal({})).toContain("PX402_MERCHANT_TOKEN")
  })

  test("refuses the .env.example placeholder token", () => {
    expect(refusal({ PX402_MERCHANT_TOKEN: "change-me-long-random-token" })).toContain(
      "placeholder",
    )
  })

  test("a short token only warns in test mode", () => {
    expect(loadConfig(base).warnings.join("\n")).toContain("shorter than 16 characters")
    const long = loadConfig({ PX402_MERCHANT_TOKEN: "a".repeat(16) })
    expect(long.warnings.join("\n")).not.toContain("shorter than")
  })

  test("rejects an unknown provider", () => {
    expect(refusal({ ...base, PX402_PROVIDER: "other" })).toContain("unknown PX402_PROVIDER")
  })
})
