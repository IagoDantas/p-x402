import {
  CREDIT_PROOF_DOMAIN,
  type CreditPaymentRequirements,
  type CreditProofFields,
  CreditSettleRequestSchema,
  creditIdFor,
  creditProofMessage,
  type PixPaymentRequirements,
  signCreditProof,
  verifyCreditProof,
} from "@p-x402/core"
import { brCode, ORIGIN, PAY_TO } from "../fixtures"

/** The fixtures of docs/prepaid-credit.md section 3: the keys and signatures there are these. */
export const CREDIT_MERCHANT_ID = "loja1"
export const CREDIT_CHARGE_ID = "pix_char_mock_0001"
export const CREDIT_PRICE = "5"
export const CREDIT_DEPOSIT = "2000"

/** RFC 8410 PKCS#8 prefix for an Ed25519 private key; the 32-byte seed follows it. */
export const PKCS8_ED25519_PREFIX = "302e020100300506032b657004220420"

/** Bytes 0x00..0x1f. */
export const SEED_HEX = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join(
  "",
)

export const DEPOSIT_FIELDS: CreditProofFields = {
  method: "GET",
  url: `${ORIGIN}/cotacao?ativo=PETR4`,
  payTo: PAY_TO,
  maxAmount: "100",
  chargeId: CREDIT_CHARGE_ID,
  timestamp: 1796040000,
  nonce: "q8Zr3Kx0VbN1sT6wYpL2dA",
}

export const VOUCHER_FIELDS: CreditProofFields = {
  method: "GET",
  url: `${ORIGIN}/cotacao?ativo=VALE3`,
  payTo: PAY_TO,
  maxAmount: "100",
  chargeId: "",
  timestamp: 1796040007,
  nonce: "Hc4m9TQe2LwX7aZpB0kR1g",
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** Imports the seed as PKCS#8 and reads the raw public key back from its JWK `x`. */
export async function keyFromSeed(
  seedHex: string,
): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    hexToBytes(PKCS8_ED25519_PREFIX + seedHex),
    { name: "Ed25519" },
    true,
    ["sign"],
  )
  const jwk = await crypto.subtle.exportKey("jwk", privateKey)
  if (typeof jwk.x !== "string") throw new Error("Ed25519 JWK without x")
  return { privateKey, publicKey: jwk.x }
}

function standardBase64(text: string): string {
  let binary = ""
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function depositRequirements(): PixPaymentRequirements {
  return {
    scheme: "exact",
    network: "pix:br",
    amount: CREDIT_DEPOSIT,
    asset: "BRL",
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: {
      paymentFlow: "upfront",
      assetTransferMethod: "pix-charge",
      provider: "mock",
      resourceUrl: `${ORIGIN}/`,
      chargeId: CREDIT_CHARGE_ID,
      brCode: brCode("20.00", "PX402CREDIT0001"),
      expiresAt: "2026-11-30T12:05:00.000Z",
    },
  }
}

function creditRequirements(resourceUrl: string, withDeposit: boolean): CreditPaymentRequirements {
  return {
    scheme: "credit",
    network: "pix:br",
    amount: CREDIT_PRICE,
    asset: "BRL",
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: {
      paymentFlow: "upfront",
      resourceUrl,
      ...(withDeposit ? { deposit: depositRequirements() } : {}),
    },
  }
}

type Body = Record<string, unknown>

/** A `POST /credit/settle` body as the server SDK sends it, in contract key order. */
function settleBody(
  type: "deposit" | "voucher",
  publicKey: string,
  signature: string,
): Body & { paymentPayload: Body & { payload: Body } } {
  const fields = type === "deposit" ? DEPOSIT_FIELDS : VOUCHER_FIELDS
  const requirements = creditRequirements(fields.url, type === "deposit")
  return {
    x402Version: 2,
    method: fields.method,
    paymentPayload: {
      x402Version: 2,
      ...(type === "deposit"
        ? {
            resource: {
              url: fields.url,
              description: "Cotação de ativos",
              mimeType: "application/json",
            },
          }
        : {}),
      accepted: requirements,
      payload: {
        type,
        publicKey,
        ...(type === "deposit" ? { chargeId: fields.chargeId } : {}),
        maxAmount: fields.maxAmount,
        timestamp: fields.timestamp,
        nonce: fields.nonce,
        signature,
      },
    },
    paymentRequirements: requirements,
  }
}

function withPayload(body: ReturnType<typeof settleBody>, payload: Body): Body {
  return { ...body, paymentPayload: { ...body.paymentPayload, payload } }
}

/** What step 1 of `POST /credit/settle` decides for a body whose versions are 2. */
export function settleBodyExpected(
  value: unknown,
): { ok: true } | { ok: false; errorCode: string } {
  return CreditSettleRequestSchema.safeParse(value).success
    ? { ok: true }
    : { ok: false, errorCode: "invalid_payload" }
}

export async function buildCreditVectors() {
  const { privateKey, publicKey } = await keyFromSeed(SEED_HEX)
  const depositSignature = await signCreditProof(privateKey, DEPOSIT_FIELDS)
  const voucherSignature = await signCreditProof(privateKey, VOUCHER_FIELDS)
  const creditId = await creditIdFor(CREDIT_MERCHANT_ID, publicKey)

  const messageCase = (id: string, description: string, fields: CreditProofFields) => {
    const message = creditProofMessage(fields)
    return {
      id,
      description,
      fields,
      expected: { message, messageBase64: standardBase64(message) },
    }
  }

  const signCase = (
    id: string,
    description: string,
    fields: CreditProofFields,
    signature: string,
  ) => ({
    id,
    description,
    seed: SEED_HEX,
    fields,
    expected: { publicKey, signature },
  })

  const verifyInputs: {
    id: string
    description: string
    fields: CreditProofFields
    signature?: string
  }[] = [
    {
      id: "verify/valid-deposit",
      description: "the deposit proof as signed",
      fields: DEPOSIT_FIELDS,
    },
    {
      id: "verify/valid-voucher",
      description: "the voucher proof as signed",
      fields: VOUCHER_FIELDS,
      signature: voucherSignature,
    },
    {
      id: "verify/tampered-method",
      description: "the proof for GET presented for POST",
      fields: { ...DEPOSIT_FIELDS, method: "POST" },
    },
    {
      id: "verify/tampered-path",
      description: "the proof for /cotacao presented for /cotacoes",
      fields: { ...DEPOSIT_FIELDS, url: `${ORIGIN}/cotacoes?ativo=PETR4` },
    },
    {
      id: "verify/tampered-query",
      description: "the proof for ?ativo=PETR4 presented for ?ativo=VALE3",
      fields: { ...DEPOSIT_FIELDS, url: `${ORIGIN}/cotacao?ativo=VALE3` },
    },
    {
      id: "verify/tampered-pay-to",
      description: "another payee",
      fields: { ...DEPOSIT_FIELDS, payTo: "outra-loja" },
    },
    {
      id: "verify/tampered-max-amount",
      description: "a higher price cap",
      fields: { ...DEPOSIT_FIELDS, maxAmount: "1000" },
    },
    {
      id: "verify/tampered-charge-id",
      description: "another deposit charge",
      fields: { ...DEPOSIT_FIELDS, chargeId: "pix_char_mock_0002" },
    },
    {
      id: "verify/tampered-charge-id-dropped",
      description: "the deposit proof presented as a voucher (empty chargeId line)",
      fields: { ...DEPOSIT_FIELDS, chargeId: "" },
    },
    {
      id: "verify/tampered-timestamp",
      description: "a timestamp one second later",
      fields: { ...DEPOSIT_FIELDS, timestamp: DEPOSIT_FIELDS.timestamp + 1 },
    },
    {
      id: "verify/tampered-nonce",
      description: "another nonce",
      fields: { ...DEPOSIT_FIELDS, nonce: "q8Zr3Kx0VbN1sT6wYpL2dB" },
    },
    {
      id: "verify/tampered-signature",
      description: "the voucher signature presented with the deposit fields",
      fields: DEPOSIT_FIELDS,
      signature: voucherSignature,
    },
  ]
  const verifyCases = []
  for (const input of verifyInputs) {
    const signature = input.signature ?? depositSignature
    verifyCases.push({
      id: input.id,
      description: input.description,
      publicKey,
      fields: input.fields,
      signature,
      expected: { valid: await verifyCreditProof(publicKey, input.fields, signature) },
    })
  }

  const deposit = settleBody("deposit", publicKey, depositSignature)
  const voucher = settleBody("voucher", publicKey, voucherSignature)
  const depositPayload = deposit.paymentPayload.payload
  const payloadInputs: { id: string; description: string; value: Body }[] = [
    { id: "payload/valid-deposit", description: "a deposit settle body", value: deposit },
    { id: "payload/valid-voucher", description: "a voucher settle body", value: voucher },
    {
      id: "payload/invalid-short-nonce",
      description: "a nonce of 21 characters (the minimum is 22)",
      value: withPayload(deposit, { ...depositPayload, nonce: "q8Zr3Kx0VbN1sT6wYpL2d" }),
    },
    {
      id: "payload/invalid-public-key-42",
      description: "a public key of 42 characters (an Ed25519 key is 43)",
      value: withPayload(deposit, { ...depositPayload, publicKey: publicKey.slice(0, 42) }),
    },
    {
      id: "payload/invalid-lowercase-method",
      description: "method must be uppercase",
      value: { ...deposit, method: "get" },
    },
    {
      id: "payload/invalid-charge-id-newline",
      description: "a chargeId holding a newline would add a line to the signed message",
      value: withPayload(deposit, { ...depositPayload, chargeId: "pix_char_mock_0001\nx" }),
    },
    {
      id: "payload/invalid-extra-key",
      description: "the payload object is strict: an unknown key makes it invalid",
      value: withPayload(deposit, { ...depositPayload, memo: "x" }),
    },
    {
      id: "payload/invalid-type",
      description: "type is neither deposit nor voucher",
      value: withPayload(deposit, { ...depositPayload, type: "withdraw" }),
    },
  ]

  return {
    area: "credit-proof",
    format: {
      scheme:
        "scheme credit on network pix:br; the client signs every call with an Ed25519 key, and the facilitator verifies",
      message: `the UTF-8 bytes of 8 lines joined by "\\n", no trailing newline: ${CREDIT_PROOF_DOMAIN}, METHOD, url, payTo, maxAmount, chargeId (empty string for a voucher), timestamp (decimal unix seconds), nonce`,
      url: "canonicalRequestUrl(request URL) = origin + pathname + search",
      signature:
        "Ed25519 (RFC 8032) over the message bytes; deterministic, so the same key and message always give the same signature",
      encoding: "publicKey, signature and nonce are base64url (RFC 4648 section 5) without padding",
      seed: `seed = bytes 0x00..0x1f, imported as PKCS#8 (${PKCS8_ED25519_PREFIX} || seed); publicKey is the raw 32-byte key`,
      creditId:
        'creditId = "cr_" + base64url(SHA-256(UTF-8(merchantId + "\\n" + publicKey))), without padding',
      fields: {
        publicKey: "^[A-Za-z0-9_-]{43}$, decoding to exactly 32 bytes",
        signature: "^[A-Za-z0-9_-]{86}$, decoding to exactly 64 bytes",
        nonce: "^[A-Za-z0-9_-]{22,64}$",
        timestamp: "an integer in unix seconds, from 1 to 9999999999",
        maxAmount: "an atomic amount: a non-negative integer string of centavos",
        chargeId: "^[A-Za-z0-9_.:-]{1,128}$",
        method: "^[A-Z]{1,16}$",
        payTo: "1 to 128 characters, with no control characters [\\x00-\\x1f\\x7f]",
        creditId: "^cr_[A-Za-z0-9_-]{43}$",
        balance: "^(0|[1-9][0-9]{0,15})$",
      },
      payloadKeyOrder:
        "type, publicKey, chargeId (deposit only), maxAmount, timestamp, nonce, signature; the payload object is strict",
      caseGroups: {
        message: "fields -> expected.message and its standard base64 (expected.messageBase64)",
        sign: "seed and fields -> expected.publicKey and expected.signature",
        "credit-id": "merchantId and publicKey -> expected.creditId",
        verify: "publicKey, fields and signature -> expected.valid",
        payload:
          "a POST /credit/settle body (versions are 2) -> expected: {ok: true} or {ok: false, errorCode}",
      },
    },
    cases: [
      messageCase("message/deposit", "the deposit of section 3.3", DEPOSIT_FIELDS),
      messageCase(
        "message/voucher",
        "the voucher of section 3.3: an empty 6th line",
        VOUCHER_FIELDS,
      ),
      signCase("sign/deposit", "the deposit of section 3.3", DEPOSIT_FIELDS, depositSignature),
      signCase("sign/voucher", "the voucher of section 3.3", VOUCHER_FIELDS, voucherSignature),
      {
        id: "credit-id/basic",
        description: "merchant loja1 with the seed's public key",
        merchantId: CREDIT_MERCHANT_ID,
        publicKey,
        expected: { creditId },
      },
      ...verifyCases,
      ...payloadInputs.map((c) => ({ ...c, expected: settleBodyExpected(c.value) })),
    ],
  }
}
