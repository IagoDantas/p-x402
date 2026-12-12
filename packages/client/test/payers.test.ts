import { describe, expect, test } from "bun:test"
import { isPx402Error } from "@p-x402/core"
import { simulatePayer, terminalPayer } from "../src"
import { brCode, EXPIRES_AT, RESOURCE } from "./helpers"

const charge = {
  chargeId: "pix_char/mock 1",
  amount: "500",
  brCode: brCode("5.00"),
  expiresAt: EXPIRES_AT,
  resourceUrl: RESOURCE,
}

describe("simulatePayer", () => {
  test("facilitator variant POSTs the dev simulate endpoint with the merchant token", async () => {
    const seen: { method: string; url: string; authorization: string | null }[] = []
    const payer = simulatePayer({
      facilitatorUrl: "http://facilitator.test/",
      token: "tok-loja1",
      fetch: async (request) => {
        seen.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.get("authorization"),
        })
        return new Response("{}", { status: 200 })
      },
    })
    await payer.pay(charge)
    expect(seen).toEqual([
      {
        method: "POST",
        url: "http://facilitator.test/dev/charges/pix_char%2Fmock%201/simulate-payment",
        authorization: "Bearer tok-loja1",
      },
    ])
  })

  test("both variants declare that they never pay the BR Code", () => {
    expect(simulatePayer({ facilitatorUrl: "http://f.test", token: "t" }).paysBrCode).toBe(false)
    expect(simulatePayer({ simulate: async () => {} }).paysBrCode).toBe(false)
  })

  test("facilitator variant throws on non-2xx", async () => {
    const payer = simulatePayer({
      facilitatorUrl: "http://facilitator.test",
      token: "tok-loja1",
      fetch: async () => new Response("not found", { status: 404 }),
    })
    let error: unknown
    try {
      await payer.pay(charge)
    } catch (e) {
      error = e
    }
    expect(isPx402Error(error)).toBe(true)
    if (isPx402Error(error)) {
      expect(error.code).toBe("payer_failed")
      expect(error.details).toEqual({ chargeId: "pix_char/mock 1", status: 404 })
    }
  })

  test("function variant forwards the charge id", async () => {
    const ids: string[] = []
    const payer = simulatePayer({
      simulate: async (id) => {
        ids.push(id)
      },
    })
    await payer.pay(charge)
    expect(ids).toEqual(["pix_char/mock 1"])
  })
})

describe("terminalPayer", () => {
  function io(answer: string) {
    const lines: string[] = []
    const prompts: string[] = []
    return {
      lines,
      prompts,
      options: {
        write: (line: string) => lines.push(line),
        ask: async (prompt: string) => {
          prompts.push(prompt)
          return answer
        },
      },
    }
  }

  test("prints the label, the amount and the full copy-and-paste code, then resolves on paguei", async () => {
    const t = io("  Paguei \n")
    const payer = terminalPayer({ ...t.options, label: "REAL MONEY" })
    await payer.pay(charge)
    expect(t.lines[0]).toBe("=== REAL MONEY ===")
    expect(t.lines.join("\n")).toContain("R$ 5,00")
    expect(t.lines).toContain(charge.brCode)
    expect(t.prompts[0]).toContain("R$ 5,00")
  })

  test("any other answer cancels with payer_failed", async () => {
    const payer = terminalPayer(io("").options)
    let error: unknown
    try {
      await payer.pay(charge)
    } catch (e) {
      error = e
    }
    expect(isPx402Error(error) && error.code).toBe("payer_failed")
  })

  test("saves the QR image when given one and a saveQr", async () => {
    const t = io("paguei")
    const saved: string[] = []
    const payer = terminalPayer({
      ...t.options,
      saveQr: async (dataUrl) => {
        saved.push(dataUrl)
        return "/tmp/qr.png"
      },
    })
    await payer.pay({ ...charge, brCodeBase64: "data:image/png;base64,AAAA" })
    expect(saved).toEqual(["data:image/png;base64,AAAA"])
    expect(t.lines.join("\n")).toContain("/tmp/qr.png")
  })

  test("pays the BR Code itself and declares that the person checks dynamic amounts", () => {
    const payer = terminalPayer(io("paguei").options)
    expect(payer.paysBrCode).toBe(true)
    expect(payer.checksDynamicAmount).toBe(true)
  })

  test("never makes a network call", async () => {
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response("{}")
    }) as unknown as typeof fetch
    try {
      await terminalPayer(io("paguei").options).pay(charge)
    } finally {
      globalThis.fetch = original
    }
    expect(calls).toBe(0)
  })
})
