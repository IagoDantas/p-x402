export const X402_VERSION = 2
export const PIX_SCHEME = "exact"
export const PIX_NETWORK = "pix:br"
export const PIX_ASSET = "BRL"
export const PIX_PAYMENT_FLOW = "upfront"
export const PIX_ASSET_TRANSFER_METHOD = "pix-charge"

export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED"
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE"
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE"

/** Charges live this long. AbacatePay's minimum `expiresIn`. */
export const CHARGE_TTL_SECONDS = 300
/** A paid charge can still be consumed this long after payment, even past its expiry. */
export const PAID_GRACE_SECONDS = 86_400
/** Retry-After sent with `settlement_pending`. */
export const SETTLEMENT_PENDING_RETRY_AFTER_SECONDS = 2

export const CREDIT_SCHEME = "credit"
export const CREDIT_PROOF_DOMAIN = "p-x402-credit-v1"
export const CREDIT_EXTENSION_KEY = "credit"
/** ±window, in seconds, around facilitator time. */
export const CREDIT_PROOF_WINDOW_SECONDS = 60
/** Nonce rows live this much longer than the window (see section 10). */
export const CREDIT_NONCE_RETENTION_SLACK_SECONDS = 300
/** A credit is usable this long after its latest deposit. */
export const CREDIT_TTL_SECONDS = 2_592_000
export const CREDIT_DEFAULT_DESCRIPTION = "Crédito pré-pago"
