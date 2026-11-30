import { describe, expect, test } from "bun:test"
import {
  base64UrlDecode,
  base64UrlEncode,
  CREDIT_PROOF_DOMAIN,
  CreditPaymentPayloadSchema,
  type CreditPaymentRequirements,
  type CreditProofFields,
  CreditReverseRequestSchema,
  CreditSettleRequestSchema,
  CreditStatementSchema,
  canonicalRequestUrl,
  creditIdFor,
  creditProofMessage,
  generateCreditKey,
  isPx402Error,
  isPx402ErrorCode,
  type PixPaymentRequirements,
  PX402_ERROR_CODES,
  readCreditReceiptInfo,
  signCreditProof,
  verifyCreditProof,
} from "../src"

const PUBLIC_KEY = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
const CREDIT_ID = "cr_KnyhRle_c3kkZH-iB6w7NG3CVi0EjXjRwyEBrzoFp9M"
const DEPOSIT_SIGNATURE =
  "RfI1CCe8mDgKH0S5MXMCHZhQD9YzMnTE2QdK80q89bnYuvG-Qb7bhBjqdF2yWo1HYCY0lfUvfEbH7rrS11hKCQ"
const VOUCHER_SIGNATURE =
  "3fL1-imAWorsUcsDcVjLpwXpnbH0SwaTTK5407i1BTQxKpBwQzGpkkC2-F8xJ4eSww0gkPObWJwnaZ6kAUzrDA"

const depositFields: CreditProofFields = {
  method: "GET",
  url: "https://api.example.com/cotacao?ativo=PETR4",
  payTo: "loja-exemplo",
  maxAmount: "100",
  chargeId: "pix_char_mock_0001",
  timestamp: 1796040000,
  nonce: "q8Zr3Kx0VbN1sT6wYpL2dA",
}
const voucherFields: CreditProofFields = {
  ...depositFields,
  url: "https://api.example.com/cotacao?ativo=VALE3",
  chargeId: "",
  timestamp: 1796040007,
  nonce: "Hc4m9TQe2LwX7aZpB0kR1g",
}

async function seedKey(): Promise<CryptoKey> {
  const pkcs8 = new Uint8Array(48)
  pkcs8.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22])
  pkcs8.set([0x04, 0x20], 14)
  for (let i = 0; i < 32; i++) pkcs8[16 + i] = i
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"])
}

const deposit: PixPaymentRequirements = {
  scheme: "exact",
  network: "pix:br",
  amount: "2000",
  asset: "BRL",
  payTo: "loja-exemplo",
  maxTimeoutSeconds: 300,
  extra: {
    paymentFlow: "upfront",
    assetTransferMethod: "pix-charge",
    provider: "mock",
    resourceUrl: "https://api.example.com/",
    chargeId: "pix_char_mock_0001",
    brCode: "00020101021226",
    expiresAt: "2026-11-30T12:05:00.000Z",
  },
}
const offer: CreditPaymentRequirements = {
  scheme: "credit",
  network: "pix:br",
  amount: "5",
  asset: "BRL",
  payTo: "loja-exemplo",
  maxTimeoutSeconds: 300,
  extra: {
    paymentFlow: "upfront",
    resourceUrl: "https://api.example.com/cotacao?ativo=PETR4",
    deposit,
  },
}
const depositPayload = {
  x402Version: 2,
  accepted: offer,
  payload: {
    type: "deposit",
    publicKey: PUBLIC_KEY,
    chargeId: "pix_char_mock_0001",
    maxAmount: "100",
    timestamp: 1796040000,
    nonce: "q8Zr3Kx0VbN1sT6wYpL2dA",
    signature: DEPOSIT_SIGNATURE,
  },
}
const voucherPayload = {
  x402Version: 2,
  accepted: {
    ...offer,
    extra: { paymentFlow: "upfront", resourceUrl: "https://api.example.com/cotacao?ativo=VALE3" },
  },
  payload: {
    type: "voucher",
    publicKey: PUBLIC_KEY,
    maxAmount: "100",
    timestamp: 1796040007,
    nonce: "Hc4m9TQe2LwX7aZpB0kR1g",
    signature: VOUCHER_SIGNATURE,
  },
}

function withPayload(change: Record<string, unknown>, drop?: string) {
  const payload: Record<string, unknown> = { ...voucherPayload.payload, ...change }
  if (drop) delete payload[drop]
  return { ...voucherPayload, payload }
}

describe("error codes", () => {
  test("the 7 credit codes are appended after payment_rejected, in order", () => {
    const credit = [
      "credit_not_found",
      "credit_insufficient",
      "credit_frozen",
      "credit_expired",
      "credit_proof_invalid",
      "credit_proof_expired",
      "credit_proof_replayed",
    ]
    const at = PX402_ERROR_CODES.indexOf("payment_rejected")
    expect(PX402_ERROR_CODES.slice(at + 1) as string[]).toEqual(credit)
    for (const code of credit) expect(isPx402ErrorCode(code)).toBe(true)
  })
})

describe("base64url", () => {
  test("round trips every length and uses the url alphabet without padding", () => {
    for (let n = 0; n < 70; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 251) & 0xff)
      const text = base64UrlEncode(bytes)
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/)
      expect(base64UrlDecode(text)).toEqual(bytes)
    }
    expect(base64UrlEncode(Uint8Array.from([0xfb, 0xff]))).toBe("-_8")
  })

  test("refuses padding, the standard alphabet, a bad length and non-canonical trailing bits", () => {
    for (const bad of [
      "AA==",
      "+/8",
      "A",
      "AAAAA",
      "AB",
      "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbh",
      "a b",
    ]) {
      expect(base64UrlDecode(bad)).toBeUndefined()
    }
    expect(base64UrlDecode("")).toEqual(new Uint8Array(0))
  })
})

describe("canonical message", () => {
  test("is the 8 lines of section 3.4 with no trailing newline", () => {
    expect(creditProofMessage(depositFields)).toBe(
      [
        "p-x402-credit-v1",
        "GET",
        "https://api.example.com/cotacao?ativo=PETR4",
        "loja-exemplo",
        "100",
        "pix_char_mock_0001",
        "1796040000",
        "q8Zr3Kx0VbN1sT6wYpL2dA",
      ].join("\n"),
    )
    const voucher = creditProofMessage(voucherFields)
    expect(voucher.split("\n")).toHaveLength(8)
    expect(voucher.split("\n")[5]).toBe("")
    expect(voucher.startsWith(`${CREDIT_PROOF_DOMAIN}\n`)).toBe(true)
    expect(voucher.endsWith("\n")).toBe(false)
  })

  test("refuses a field with a newline and a non-integer timestamp", () => {
    for (const fields of [
      { ...voucherFields, payTo: "a\nb" },
      { ...voucherFields, chargeId: "x\n" },
      { ...voucherFields, timestamp: 1.5 },
    ]) {
      try {
        creditProofMessage(fields)
        throw new Error("expected a throw")
      } catch (error) {
        expect(isPx402Error(error) && error.code === "invalid_payload").toBe(true)
      }
    }
  })

  test("canonicalRequestUrl keeps origin, path and query and drops the fragment", () => {
    expect(canonicalRequestUrl("https://API.example.com:443/cotacao?ativo=PETR4#x")).toBe(
      "https://api.example.com/cotacao?ativo=PETR4",
    )
    expect(canonicalRequestUrl(new URL("http://localhost:8080/a/b"))).toBe(
      "http://localhost:8080/a/b",
    )
    expect(canonicalRequestUrl("https://api.example.com/a?")).toBe("https://api.example.com/a")
  })
})

describe("sign and verify", () => {
  test("the seed key reproduces the public key, creditId and signatures of section 3", async () => {
    const privateKey = await seedKey()
    expect(await signCreditProof(privateKey, depositFields)).toBe(DEPOSIT_SIGNATURE)
    expect(await signCreditProof(privateKey, voucherFields)).toBe(VOUCHER_SIGNATURE)
    expect(await verifyCreditProof(PUBLIC_KEY, depositFields, DEPOSIT_SIGNATURE)).toBe(true)
    expect(await verifyCreditProof(PUBLIC_KEY, voucherFields, VOUCHER_SIGNATURE)).toBe(true)
    expect(await creditIdFor("loja1", PUBLIC_KEY)).toBe(CREDIT_ID)
  })

  test("generateCreditKey round trips and keeps the private key non-extractable", async () => {
    const { keyPair, publicKey } = await generateCreditKey()
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(keyPair.privateKey.extractable).toBe(false)
    const signature = await signCreditProof(keyPair.privateKey, voucherFields)
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/)
    expect(await verifyCreditProof(publicKey, voucherFields, signature)).toBe(true)
    expect(await verifyCreditProof(PUBLIC_KEY, voucherFields, signature)).toBe(false)
    expect(await creditIdFor("loja1", publicKey)).not.toBe(CREDIT_ID)
  })

  test("every tampered field fails", async () => {
    const tampered: Partial<CreditProofFields>[] = [
      { method: "POST" },
      { url: "https://api.example.com/cotacao?ativo=PETR3" },
      { url: "https://api.example.com/outra?ativo=PETR4" },
      { payTo: "loja-outra" },
      { maxAmount: "101" },
      { chargeId: "pix_char_mock_0002" },
      { chargeId: "" },
      { timestamp: 1796040001 },
      { nonce: "q8Zr3Kx0VbN1sT6wYpL2dB" },
    ]
    for (const change of tampered) {
      expect(
        await verifyCreditProof(PUBLIC_KEY, { ...depositFields, ...change }, DEPOSIT_SIGNATURE),
      ).toBe(false)
    }
  })

  test("returns false and never throws on garbage", async () => {
    const cases: [unknown, unknown, unknown][] = [
      [PUBLIC_KEY.slice(0, 42), depositFields, DEPOSIT_SIGNATURE],
      [PUBLIC_KEY, depositFields, DEPOSIT_SIGNATURE.slice(0, 85)],
      [`${PUBLIC_KEY.slice(0, 42)}h`, depositFields, DEPOSIT_SIGNATURE],
      ["!".repeat(43), depositFields, DEPOSIT_SIGNATURE],
      [PUBLIC_KEY, depositFields, "A".repeat(86)],
      [PUBLIC_KEY, { ...depositFields, payTo: "x\ny" }, DEPOSIT_SIGNATURE],
      [PUBLIC_KEY, { ...depositFields, timestamp: Number.NaN }, DEPOSIT_SIGNATURE],
      [undefined, depositFields, DEPOSIT_SIGNATURE],
      [PUBLIC_KEY, null, DEPOSIT_SIGNATURE],
      [PUBLIC_KEY, depositFields, 42],
      ["", depositFields, ""],
    ]
    for (const [key, fields, signature] of cases) {
      expect(
        await verifyCreditProof(key as string, fields as CreditProofFields, signature as string),
      ).toBe(false)
    }
  })

  test("creditIdFor differs per merchant", async () => {
    const other = await creditIdFor("loja2", PUBLIC_KEY)
    expect(other).toMatch(/^cr_[A-Za-z0-9_-]{43}$/)
    expect(other).not.toBe(CREDIT_ID)
  })
})

describe("payload schemas", () => {
  test("the section 3.3 deposit and voucher parse with payload keys in contract order", () => {
    const dep = CreditPaymentPayloadSchema.parse(depositPayload)
    expect(Object.keys(dep.payload)).toEqual([
      "type",
      "publicKey",
      "chargeId",
      "maxAmount",
      "timestamp",
      "nonce",
      "signature",
    ])
    expect(Object.keys(dep.accepted)).toEqual([
      "scheme",
      "network",
      "amount",
      "asset",
      "payTo",
      "maxTimeoutSeconds",
      "extra",
    ])
    expect(Object.keys(dep.accepted.extra)).toEqual(["paymentFlow", "resourceUrl", "deposit"])
    const voucher = CreditPaymentPayloadSchema.parse(voucherPayload)
    expect(voucher.payload.type).toBe("voucher")
    expect(voucher.accepted.extra.deposit).toBeUndefined()
  })

  test("invalid payloads are refused", () => {
    const bad = [
      withPayload({ nonce: "a".repeat(21) }),
      withPayload({ nonce: "a".repeat(65) }),
      withPayload({ publicKey: PUBLIC_KEY.slice(0, 42) }),
      withPayload({ publicKey: `${PUBLIC_KEY.slice(0, 42)}h` }),
      withPayload({ signature: VOUCHER_SIGNATURE.slice(0, 85) }),
      withPayload({ signature: `${VOUCHER_SIGNATURE.slice(0, 85)}B` }),
      withPayload({ extra: 1 }),
      withPayload({ chargeId: "pix_char_mock_0001" }),
      withPayload({ type: "exact" }),
      withPayload({ timestamp: 0 }),
      withPayload({ timestamp: 10_000_000_000 }),
      withPayload({ timestamp: 1796040007.5 }),
      withPayload({ timestamp: "1796040007" }),
      withPayload({ maxAmount: "0" }),
      withPayload({}, "nonce"),
      { ...depositPayload, payload: { ...depositPayload.payload, chargeId: "pix\n1" } },
      { ...depositPayload, payload: { ...depositPayload.payload, chargeId: undefined } },
      { ...voucherPayload, accepted: { ...voucherPayload.accepted, payTo: "loja\nexemplo" } },
      { ...voucherPayload, accepted: { ...voucherPayload.accepted, scheme: "exact" } },
    ]
    for (const value of bad) expect(CreditPaymentPayloadSchema.safeParse(value).success).toBe(false)
  })

  test("settle request needs an uppercase method", () => {
    const body = {
      x402Version: 2,
      method: "GET",
      paymentPayload: depositPayload,
      paymentRequirements: offer,
    }
    expect(CreditSettleRequestSchema.safeParse(body).success).toBe(true)
    for (const method of ["get", "", "G E T", "A".repeat(17)]) {
      expect(CreditSettleRequestSchema.safeParse({ ...body, method }).success).toBe(false)
    }
  })

  test("reverse request is strict", () => {
    const body = { x402Version: 2, publicKey: PUBLIC_KEY, nonce: voucherFields.nonce, timestamp: 1 }
    expect(CreditReverseRequestSchema.safeParse(body).success).toBe(true)
    expect(CreditReverseRequestSchema.safeParse({ ...body, amount: "5" }).success).toBe(false)
    expect(CreditReverseRequestSchema.safeParse({ ...body, x402Version: 1 }).success).toBe(false)
  })

  test("statement of section 5.3 parses", () => {
    const statement = {
      creditId: CREDIT_ID,
      balance: "1995",
      frozen: false,
      expiresAt: "2026-12-30T12:00:00.000Z",
      entries: [
        {
          id: `dep_${"a".repeat(32)}`,
          kind: "deposit",
          amount: "2000",
          ref: "pix_char_mock_0001",
          balanceAfter: "2000",
          at: "2026-11-30T12:00:00.000Z",
        },
        {
          id: `dbt_${"b".repeat(32)}`,
          kind: "debit",
          amount: "-5",
          ref: "q8Zr3Kx0VbN1sT6wYpL2dA",
          balanceAfter: "1995",
          at: "2026-11-30T12:00:00.000Z",
        },
      ],
    }
    expect(CreditStatementSchema.safeParse(statement).success).toBe(true)
    expect(CreditStatementSchema.safeParse({ ...statement, balance: "-1" }).success).toBe(false)
  })
})

describe("readCreditReceiptInfo", () => {
  const info = {
    creditId: CREDIT_ID,
    balance: "1995",
    expiresAt: "2026-12-30T12:00:00.000Z",
    deposit: { chargeId: "pix_char_mock_0001", amount: "2000" },
  }
  const base = { success: true, transaction: `dbt_${"5".repeat(32)}`, network: "pix:br" }

  test("reads the section 3.5 receipt and strips unknown keys", () => {
    const settlement = { ...base, extensions: { credit: { info: { ...info, payer: "x" } } } }
    expect(readCreditReceiptInfo(settlement)).toEqual(info)
  })

  test("undefined when absent or invalid", () => {
    const invalid: unknown[] = [
      undefined,
      null,
      "x",
      { info: null },
      { info: { ...info, balance: "-1" } },
      { info: { ...info, creditId: "cr_short" } },
      { info: { ...info, expiresAt: "tomorrow" } },
      { info: { ...info, deposit: { chargeId: "c", amount: "0" } } },
    ]
    expect(readCreditReceiptInfo(base)).toBeUndefined()
    for (const credit of invalid) {
      expect(readCreditReceiptInfo({ ...base, extensions: { credit } })).toBeUndefined()
    }
  })
})
