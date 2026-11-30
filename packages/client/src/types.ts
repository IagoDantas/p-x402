import type { FetchLike } from "@p-x402/core"

/** What a payer receives. Contract: never pay more than `amount` (centavos). */
export interface PixChargeToPay {
  chargeId: string
  /** Centavos, positive integer string. */
  amount: string
  brCode: string
  brCodeBase64?: string
  expiresAt: string
  resourceUrl: string
}

export interface PixPayer {
  pay(charge: PixChargeToPay): Promise<void>
  /**
   * False only for payers that never pay the BR Code itself (such as `simulatePayer`, which marks the
   * charge paid by id). The client then skips the BR Code amount check, which exists to stop a payer
   * from paying a code whose amount differs from the advertised one. Default true.
   */
  readonly paysBrCode?: boolean
  /**
   * A dynamic BR Code (its Pix merchant-account template carries a location URL) carries its real amount in the payload behind
   * that URL; the bank pays that amount, not tag 54. The client cannot check it offline, so it
   * refuses dynamic codes unless the payer sets this to true and itself refuses to pay a resolved
   * amount above `amount`. Default false.
   */
  readonly checksDynamicAmount?: boolean
}

export interface PaymentEvent {
  chargeId: string
  amount: string
  resourceUrl: string
  /** The PAYMENT-SIGNATURE header value; lets a caller resume after a crash. */
  paymentSignature: string
}

export interface PaymentPolicy {
  /** Centavos. Default 1000 (R$ 10,00). */
  maxPerRequest?: number
  /** Centavos, over the lifetime of the wrapped fetch. Default 5000 (R$ 50,00). */
  maxTotal?: number
  /** Full origins ("https://api.x.com") or hosts ("api.x.com", "localhost:3000"). Unset = any origin. */
  allowedOrigins?: string[]
  /** Centavos per credit deposit or top-up. Default 2000 (R$ 20,00). Used only when `credit` is set. */
  maxDeposit?: number
  /** Centavos: the most one credit call may debit; signed as maxAmount. Default 100 (R$ 1,00). Used only when `credit` is set. */
  maxCreditPerCall?: number
}

export interface RetryOptions {
  initialDelayMs?: number
  maxDelayMs?: number
  factor?: number
  /**
   * How long a paid request keeps retrying settlement_pending, counted from the first paid
   * attempt. It does not stop at the charge's expiresAt: a paid charge stays consumable for 24 h,
   * and the server answers charge_expired once an unpaid one has expired. Default 600000 (10 min).
   */
  maxWaitMs?: number
}

/** One debited credit call, read from its receipt. */
export interface CreditReceiptEvent {
  origin: string
  /** The debit entry id. */
  transaction: string
  /** Centavos debited. */
  debited: string
  creditId: string
  /** Centavos left after this debit. */
  balance: string
  expiresAt: string
  /** Present when this call carried a deposit. */
  deposit?: { chargeId: string; amount: string }
}

export interface CreditOptions {
  onReceipt?: (event: CreditReceiptEvent) => void
}

export interface WrapFetchOptions {
  payer: PixPayer
  policy?: PaymentPolicy
  onPayment?: (event: PaymentEvent) => void
  retry?: RetryOptions
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Prepaid credit (scheme `credit`). Off when absent; `{}` turns it on. */
  credit?: CreditOptions
}

/** A fetch that pays Pix 402s. `spent` is the total reserved or paid so far, in centavos. */
export type PaidFetch = ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) & {
  readonly spent: number
}

export type { FetchLike }
