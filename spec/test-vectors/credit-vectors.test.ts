import { describe, expect, test } from "bun:test"
import {
  type CreditProofFields,
  CreditSettleRequestSchema,
  creditIdFor,
  creditProofMessage,
  signCreditProof,
  verifyCreditProof,
} from "@p-x402/core"

/** The literal values of docs/prepaid-credit.md sections 3.3 and 3.5. */
const DOC = {
  publicKey: "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg",
  depositSignature:
    "RfI1CCe8mDgKH0S5MXMCHZhQD9YzMnTE2QdK80q89bnYuvG-Qb7bhBjqdF2yWo1HYCY0lfUvfEbH7rrS11hKCQ",
  voucherSignature:
    "3fL1-imAWorsUcsDcVjLpwXpnbH0SwaTTK5407i1BTQxKpBwQzGpkkC2-F8xJ4eSww0gkPObWJwnaZ6kAUzrDA",
  creditId: "cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M",
  depositMessage: [
    "p-x402-credit-v1",
    "GET",
    "https://api.example.com/cotacao?ativo=PETR4",
    "loja-exemplo",
    "100",
    "pix_char_mock_0001",
    "1796040000",
    "q8Zr3Kx0VbN1sT6wYpL2dA",
  ].join("\n"),
  voucherMessage: [
    "p-x402-credit-v1",
    "GET",
    "https://api.example.com/cotacao?ativo=VALE3",
    "loja-exemplo",
    "100",
    "",
    "1796040007",
    "Hc4m9TQe2LwX7aZpB0kR1g",
  ].join("\n"),
}

const PKCS8_PREFIX = "302e020100300506032b657004220420"

interface MessageCase {
  id: string
  fields: CreditProofFields
  expected: { message: string; messageBase64: string }
}
interface SignCase {
  id: string
  seed: string
  fields: CreditProofFields
  expected: { publicKey: string; signature: string }
}
interface CreditIdCase {
  id: string
  merchantId: string
  publicKey: string
  expected: { creditId: string }
}
interface VerifyCase {
  id: string
  publicKey: string
  fields: CreditProofFields
  signature: string
  expected: { valid: boolean }
}
interface PayloadCase {
  id: string
  value: unknown
  expected: { ok: true } | { ok: false; errorCode: string }
}
type AnyCase = { id: string } & Record<string, unknown>

const file = (await Bun.file(new URL("credit/credit-proof.json", import.meta.url)).json()) as {
  area: string
  format: { seed: string }
  cases: AnyCase[]
}
const group = <T = AnyCase>(prefix: string) =>
  file.cases.filter((c) => c.id.startsWith(`${prefix}/`)) as unknown as T[]
const byId = (id: string) => {
  const found = file.cases.find((c) => c.id === id)
  if (!found) throw new Error(`no case ${id}`)
  return found
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

async function importSeed(seedHex: string): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    hexToBytes(PKCS8_PREFIX + seedHex),
    { name: "Ed25519" },
    true,
    ["sign"],
  )
  const { x } = await crypto.subtle.exportKey("jwk", privateKey)
  return { privateKey, publicKey: x ?? "" }
}

describe("credit/credit-proof.json", () => {
  test("covers every case group of the contract", () => {
    expect(file.area).toBe("credit-proof")
    expect(file.format.seed).toContain(PKCS8_PREFIX)
    for (const id of [
      "message/deposit",
      "message/voucher",
      "sign/deposit",
      "sign/voucher",
      "credit-id/basic",
    ]) {
      expect(byId(id).id).toBe(id)
    }
    expect(group("verify").some((c) => c.id.startsWith("verify/tampered-"))).toBe(true)
    expect(group("payload").some((c) => c.id.startsWith("payload/invalid-"))).toBe(true)
    expect(new Set(file.cases.map((c) => c.id)).size).toBe(file.cases.length)
  })

  test("pins the literal values of docs/prepaid-credit.md sections 3.3, 3.4 and 3.5", () => {
    const [depositMsg, voucherMsg] = ["message/deposit", "message/voucher"].map(
      (id) => byId(id) as unknown as MessageCase,
    )
    expect(depositMsg?.expected.message).toBe(DOC.depositMessage)
    expect(voucherMsg?.expected.message).toBe(DOC.voucherMessage)
    const deposit = byId("sign/deposit") as unknown as SignCase
    const voucher = byId("sign/voucher") as unknown as SignCase
    expect(deposit.seed).toBe("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
    expect(deposit.expected).toEqual({ publicKey: DOC.publicKey, signature: DOC.depositSignature })
    expect(voucher.expected).toEqual({ publicKey: DOC.publicKey, signature: DOC.voucherSignature })
    const credit = byId("credit-id/basic") as unknown as CreditIdCase
    expect(credit).toMatchObject({ merchantId: "loja1", publicKey: DOC.publicKey })
    expect(credit.expected.creditId).toBe(DOC.creditId)
  })

  test.each(group<MessageCase>("message").map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const message = creditProofMessage(c.fields)
    expect(message).toBe(c.expected.message)
    expect(message.split("\n")).toHaveLength(8)
    expect(Buffer.from(message, "utf8").toString("base64")).toBe(c.expected.messageBase64)
  })

  test.each(group<SignCase>("sign").map((c) => [c.id, c] as const))("%s", async (_id, c) => {
    const { privateKey, publicKey } = await importSeed(c.seed)
    expect(publicKey).toBe(c.expected.publicKey)
    expect(await signCreditProof(privateKey, c.fields)).toBe(c.expected.signature)
    expect(await verifyCreditProof(publicKey, c.fields, c.expected.signature)).toBe(true)
  })

  test.each(group<CreditIdCase>("credit-id").map((c) => [c.id, c] as const))(
    "%s",
    async (_id, c) => {
      expect(await creditIdFor(c.merchantId, c.publicKey)).toBe(c.expected.creditId)
      expect(await creditIdFor(`${c.merchantId}2`, c.publicKey)).not.toBe(c.expected.creditId)
    },
  )

  test.each(group<VerifyCase>("verify").map((c) => [c.id, c] as const))("%s", async (_id, c) => {
    expect(c.expected.valid).toBe(!c.id.startsWith("verify/tampered-"))
    expect(await verifyCreditProof(c.publicKey, c.fields, c.signature)).toBe(c.expected.valid)
  })

  test.each(group<PayloadCase>("payload").map((c) => [c.id, c] as const))("%s", (_id, c) => {
    if (c.id.startsWith("payload/invalid-")) {
      expect(c.expected).toEqual({ ok: false, errorCode: "invalid_payload" })
    }
    const parsed = CreditSettleRequestSchema.safeParse(c.value)
    expect(parsed.success).toBe(c.expected.ok)
  })

  test("the sign/* signatures verify only for their own fields", async () => {
    const [deposit, voucher] = group<SignCase>("sign")
    if (!deposit || !voucher) throw new Error("sign cases missing")
    expect(
      await verifyCreditProof(
        deposit.expected.publicKey,
        voucher.fields,
        deposit.expected.signature,
      ),
    ).toBe(false)
    expect(
      await verifyCreditProof(
        voucher.expected.publicKey,
        deposit.fields,
        voucher.expected.signature,
      ),
    ).toBe(false)
  })
})
