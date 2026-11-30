import { z } from "zod"
import {
  CREDIT_EXTENSION_KEY,
  CREDIT_PROOF_DOMAIN,
  CREDIT_SCHEME,
  PIX_ASSET,
  PIX_NETWORK,
  PIX_PAYMENT_FLOW,
  X402_VERSION,
} from "./constants"
import { Px402Error } from "./errors"
import {
  AtomicAmountSchema,
  HttpUrlSchema,
  PaymentPayloadSchema,
  PixPaymentRequirementsSchema,
  type SettlementResponse,
} from "./schemas"

const encoder = new TextEncoder()
const ED25519 = { name: "Ed25519" } as const
const BASE64URL = /^[A-Za-z0-9_-]*$/

// --- base64url --------------------------------------------------------------------------------

/** base64url without padding (RFC 4648 section 5). */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function decodeStrict(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return undefined
  const padded = text
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=")
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    return undefined
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  // Non-zero unused trailing bits would let two strings name the same key, so two creditIds.
  if (base64UrlEncode(bytes) !== text) return undefined
  return bytes
}

/** Inverse of {@link base64UrlEncode}. `undefined` on padding, foreign characters or a non-canonical encoding. */
export function base64UrlDecode(text: string): Uint8Array | undefined {
  return decodeStrict(text)
}

// --- field schemas ----------------------------------------------------------------------------

export const CreditPublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "base64url Ed25519 public key")
  .refine((value) => decodeStrict(value)?.length === 32, "must decode to 32 bytes")

export const CreditSignatureSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{86}$/, "base64url Ed25519 signature")
  .refine((value) => decodeStrict(value)?.length === 64, "must decode to 64 bytes")

export const CreditNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{22,64}$/, "base64url nonce")

/** Unix seconds. */
export const CreditTimestampSchema = z.number().int().min(1).max(9_999_999_999)

export const CreditChargeIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, "charge id")

export const CreditMethodSchema = z.string().regex(/^[A-Z]{1,16}$/, "uppercase HTTP method")

export const CreditBalanceSchema = z.string().regex(/^(0|[1-9][0-9]{0,15})$/, "balance")

export const CreditIdSchema = z.string().regex(/^cr_[A-Za-z0-9_-]{43}$/, "credit id")

export const CreditEntryIdSchema = z.string().regex(/^(dep|dbt|rev)_[0-9a-f]{32}$/, "entry id")

/** payTo is a signed line of the proof, so it may not hold a newline or any other control character. */
export const CreditPayToSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i)
      if (code <= 0x1f || code === 0x7f) return false
    }
    return true
  }, "no control characters")

// --- message schemas --------------------------------------------------------------------------

export const CreditExtraSchema = z.object({
  paymentFlow: z.literal(PIX_PAYMENT_FLOW),
  resourceUrl: HttpUrlSchema,
  deposit: PixPaymentRequirementsSchema.optional(),
})
export type CreditExtra = z.infer<typeof CreditExtraSchema>

export const CreditPaymentRequirementsSchema = z.object({
  scheme: z.literal(CREDIT_SCHEME),
  network: z.literal(PIX_NETWORK),
  amount: AtomicAmountSchema,
  asset: z.literal(PIX_ASSET),
  payTo: CreditPayToSchema,
  maxTimeoutSeconds: z.number().int().positive(),
  extra: CreditExtraSchema,
})
export type CreditPaymentRequirements = z.infer<typeof CreditPaymentRequirementsSchema>

export const CreditVoucherPayloadSchema = z.strictObject({
  type: z.literal("voucher"),
  publicKey: CreditPublicKeySchema,
  maxAmount: AtomicAmountSchema,
  timestamp: CreditTimestampSchema,
  nonce: CreditNonceSchema,
  signature: CreditSignatureSchema,
})
export type CreditVoucherPayload = z.infer<typeof CreditVoucherPayloadSchema>

export const CreditDepositPayloadSchema = z.strictObject({
  type: z.literal("deposit"),
  publicKey: CreditPublicKeySchema,
  chargeId: CreditChargeIdSchema,
  maxAmount: AtomicAmountSchema,
  timestamp: CreditTimestampSchema,
  nonce: CreditNonceSchema,
  signature: CreditSignatureSchema,
})
export type CreditDepositPayload = z.infer<typeof CreditDepositPayloadSchema>

export const CreditPayloadSchema = z.discriminatedUnion("type", [
  CreditVoucherPayloadSchema,
  CreditDepositPayloadSchema,
])
export type CreditPayload = z.infer<typeof CreditPayloadSchema>

export const CreditPaymentPayloadSchema = PaymentPayloadSchema.extend({
  accepted: CreditPaymentRequirementsSchema,
  payload: CreditPayloadSchema,
})
export type CreditPaymentPayload = z.infer<typeof CreditPaymentPayloadSchema>

export const CreditReceiptInfoSchema = z.object({
  creditId: CreditIdSchema,
  balance: CreditBalanceSchema,
  expiresAt: z.iso.datetime({ offset: true }),
  deposit: z.object({ chargeId: CreditChargeIdSchema, amount: AtomicAmountSchema }).optional(),
})
export type CreditReceiptInfo = z.infer<typeof CreditReceiptInfoSchema>

// --- facilitator wire schemas -----------------------------------------------------------------

/** Body of facilitator `POST /credit/settle`. */
export const CreditSettleRequestSchema = z.object({
  x402Version: z.literal(X402_VERSION),
  method: CreditMethodSchema,
  paymentPayload: CreditPaymentPayloadSchema,
  paymentRequirements: CreditPaymentRequirementsSchema,
})
export type CreditSettleRequest = z.infer<typeof CreditSettleRequestSchema>

/**
 * Body of facilitator `POST /credit/reverse`; the request also carries the `Idempotency-Key` of
 * the /credit/settle attempt it undoes. `transaction` is the debit id the caller's own settle
 * returned, when it got one.
 */
export const CreditReverseRequestSchema = z.strictObject({
  x402Version: z.literal(X402_VERSION),
  publicKey: CreditPublicKeySchema,
  nonce: CreditNonceSchema,
  timestamp: CreditTimestampSchema,
  transaction: z
    .string()
    .regex(/^dbt_[0-9a-f]{32}$/, "debit id")
    .optional(),
})
export type CreditReverseRequest = z.infer<typeof CreditReverseRequestSchema>

export const CreditReverseResponseSchema = z.object({
  reversed: z.boolean(),
  transaction: z.string().optional(),
  balance: CreditBalanceSchema.optional(),
})
export type CreditReverseResponse = z.infer<typeof CreditReverseResponseSchema>

export const CreditStatementEntrySchema = z.object({
  id: CreditEntryIdSchema,
  kind: z.enum(["deposit", "debit", "reversal"]),
  /** Signed centavos: deposit and reversal > 0, debit < 0. */
  amount: z.string().regex(/^-?[1-9][0-9]{0,15}$/, "signed non-zero integer string"),
  /** deposit: chargeId; debit and reversal: the proof nonce. */
  ref: z.string().min(1).max(128),
  balanceAfter: CreditBalanceSchema,
  at: z.iso.datetime({ offset: true }),
})
export type CreditStatementEntry = z.infer<typeof CreditStatementEntrySchema>

/** Body of facilitator `GET /credit/:creditId`. */
export const CreditStatementSchema = z.object({
  creditId: CreditIdSchema,
  balance: CreditBalanceSchema,
  frozen: z.boolean(),
  expiresAt: z.iso.datetime({ offset: true }),
  entries: z.array(CreditStatementEntrySchema),
})
export type CreditStatement = z.infer<typeof CreditStatementSchema>

// --- proof ------------------------------------------------------------------------------------

/** `origin + pathname + search`: the URL line of the proof. Throws on an unparseable URL. */
export function canonicalRequestUrl(url: string | URL): string {
  const u = typeof url === "string" ? new URL(url) : url
  return u.origin + u.pathname + u.search
}

export interface CreditProofFields {
  method: string
  url: string
  payTo: string
  maxAmount: string
  /** The deposit charge id, or `""` for a voucher. */
  chargeId: string
  /** Unix seconds. */
  timestamp: number
  nonce: string
}

/**
 * The 8 lines that are signed. Throws `Px402Error("invalid_payload")` when a field holds a newline
 * or the timestamp is not an integer, because then the lines would not split back in one way.
 */
export function creditProofMessage(fields: CreditProofFields): string {
  const { method, url, payTo, maxAmount, chargeId, timestamp, nonce } = fields
  const text = [method, url, payTo, maxAmount, chargeId, nonce]
  if (text.some((field) => typeof field !== "string" || field.includes("\n"))) {
    throw new Px402Error("invalid_payload", "credit proof field holds a newline")
  }
  if (!Number.isSafeInteger(timestamp)) {
    throw new Px402Error("invalid_payload", "credit proof timestamp is not an integer")
  }
  return [
    CREDIT_PROOF_DOMAIN,
    method,
    url,
    payTo,
    maxAmount,
    chargeId,
    String(timestamp),
    nonce,
  ].join("\n")
}

/** A new Ed25519 key pair. The private key is not extractable; `publicKey` is its raw base64url form. */
export async function generateCreditKey(): Promise<{ keyPair: CryptoKeyPair; publicKey: string }> {
  const keyPair = (await crypto.subtle.generateKey(ED25519, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  const raw = await crypto.subtle.exportKey("raw", keyPair.publicKey)
  return { keyPair, publicKey: base64UrlEncode(new Uint8Array(raw)) }
}

/** base64url Ed25519 signature over {@link creditProofMessage}. */
export async function signCreditProof(
  privateKey: CryptoKey,
  fields: CreditProofFields,
): Promise<string> {
  const message = encoder.encode(creditProofMessage(fields))
  const signature = await crypto.subtle.sign(ED25519, privateKey, message)
  return base64UrlEncode(new Uint8Array(signature))
}

/** false on any decode, length, import or verify failure; never throws */
export async function verifyCreditProof(
  publicKey: string,
  fields: CreditProofFields,
  signature: string,
): Promise<boolean> {
  try {
    if (typeof publicKey !== "string" || typeof signature !== "string") return false
    const keyBytes = decodeStrict(publicKey)
    const signatureBytes = decodeStrict(signature)
    if (keyBytes?.length !== 32 || signatureBytes?.length !== 64) return false
    const message = encoder.encode(creditProofMessage(fields))
    const key = await crypto.subtle.importKey("raw", keyBytes, ED25519, false, ["verify"])
    return (await crypto.subtle.verify(ED25519, key, signatureBytes, message)) === true
  } catch {
    return false
  }
}

/** `"cr_" + base64url(SHA-256(merchantId + "\n" + publicKey))`. Different merchants never share one. */
export async function creditIdFor(merchantId: string, publicKey: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${merchantId}\n${publicKey}`),
  )
  return `cr_${base64UrlEncode(new Uint8Array(digest))}`
}

/** Reads and validates extensions.credit.info of a SettlementResponse; undefined when absent or invalid. */
export function readCreditReceiptInfo(
  settlement: SettlementResponse,
): CreditReceiptInfo | undefined {
  const extension = settlement.extensions?.[CREDIT_EXTENSION_KEY]
  if (typeof extension !== "object" || extension === null) return undefined
  const parsed = CreditReceiptInfoSchema.safeParse((extension as { info?: unknown }).info)
  return parsed.success ? parsed.data : undefined
}
