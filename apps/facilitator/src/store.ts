import { isPx402ErrorCode, type Px402ErrorCode } from "@p-x402/core"

/** One Pix charge issued by the facilitator. Times are ms epoch; `expiresAt` is the PSP's ISO string. */
export interface ChargeRecord {
  id: string
  merchantId: string
  payTo: string
  /** Centavos, decimal string. */
  amount: string
  resourceUrl: string
  description?: string
  provider: string
  brCode: string
  brCodeBase64?: string
  expiresAt: string
  createdAt: number
  paidAt: number | null
  disputedAt: number | null
  refundedAt: number | null
  consumedAt: number | null
  /** Idempotency-Key of the settle that consumed the charge, if it sent one. */
  consumedKey: string | null
}

/** Webhook envelope ids older than this are pruned by recordWebhookEvent. */
export const WEBHOOK_EVENT_RETENTION_MS = 7 * 24 * 3600 * 1000

/**
 * A charge that was never paid, consumed, disputed or refunded, and never credited as a deposit,
 * is deleted once both its creation and its expiry are this far in the past. Far longer than
 * PAID_GRACE_SECONDS (24 h), so a payment that lands late in the grace window still verifies.
 */
export const UNPAID_CHARGE_RETENTION_MS = 7 * 24 * 3600 * 1000
/** insert prunes old unpaid charges at most once per this interval. */
export const UNPAID_CHARGE_SWEEP_INTERVAL_MS = 60 * 1000

/** Persistence for charges and webhook de-duplication. Async so remote backends fit. */
export interface ChargeStore {
  /**
   * Throws if the id already exists. Also prunes unpaid charges older than
   * UNPAID_CHARGE_RETENTION_MS (see there), at most once per UNPAID_CHARGE_SWEEP_INTERVAL_MS.
   */
  insert(record: ChargeRecord): Promise<void>
  get(id: string): Promise<ChargeRecord | undefined>
  /** Sets paidAt only when it is unset. */
  markPaid(id: string, at: number): Promise<void>
  /** Sets disputedAt only when it is unset. */
  markDisputed(id: string, at: number): Promise<void>
  /** Sets refundedAt only when it is unset. */
  markRefunded(id: string, at: number): Promise<void>
  /**
   * Atomically sets consumedAt and consumedKey (key or null) together; true only for the single
   * caller that set them. A disputed or refunded charge is never consumed (false).
   */
  consume(id: string, at: number, key?: string): Promise<boolean>
  /**
   * Insert-if-absent; false when the event id was already recorded. Also prunes events received
   * more than WEBHOOK_EVENT_RETENTION_MS before `at`.
   */
  recordWebhookEvent(eventId: string, at: number): Promise<boolean>
  /** Removes a recorded event id so a redelivery is processed again. No-op when absent. */
  forgetWebhookEvent(eventId: string): Promise<void>
}

export type CreditEntryKind = "deposit" | "debit" | "reversal"

/** One append-only ledger row. Times are ms epoch. */
export interface CreditEntry {
  id: string
  seq: number
  creditId: string
  kind: CreditEntryKind
  /** centavos, signed: deposit > 0, debit < 0, reversal > 0 */
  amount: number
  /** deposit: chargeId; debit and reversal: the proof nonce */
  ref: string
  balanceAfter: number
  at: number
}

/** A credit with its derived state (nothing here is stored except the identity columns). */
export interface CreditView {
  creditId: string
  merchantId: string
  publicKey: string
  createdAt: number
  balance: number
  frozen: boolean
  expiresAt: number
}

export type CreditRefusal =
  | "credit_not_found"
  | "credit_insufficient"
  | "credit_frozen"
  | "credit_expired"
  | "credit_proof_expired"
  | "credit_proof_replayed"
  | "charge_not_found"
  | "charge_already_consumed"
  | "charge_disputed"
  | "charge_refunded"

export interface CreditSettleOp {
  merchantId: string
  creditId: string
  publicKey: string
  nonce: string
  /** ms */
  proofTs: number
  idemKey: string
  at: number
  windowMs: number
  /** windowMs + slack */
  nonceRetentionMs: number
  ttlMs: number
  price: number
  debitId: string
  deposit?: { chargeId: string; amount: number; entryId: string }
  /** A refusal decided before the store (deposit charge checks). The store only burns the nonce and returns it. */
  preRefusal?: Px402ErrorCode
}

export type CreditSettleResult =
  | {
      ok: true
      replay: boolean
      debit: CreditEntry
      balance: number
      expiresAt: number
      deposit?: CreditEntry
    }
  | {
      ok: false
      reason: CreditRefusal | Px402ErrorCode
      credit?: { balance: number; expiresAt: number }
    }

export interface CreditReverseOp {
  merchantId: string
  creditId: string
  nonce: string
  /** ms */
  proofTs: number
  /**
   * The Idempotency-Key of the /credit/settle attempt being undone. A debit is reversed only for
   * the attempt that made it: its nonce row must carry this key (or `debitId` must name it).
   */
  idemKey: string
  /** The debit entry id, when the caller got it back from its own successful settle. */
  debitId?: string
  at: number
  entryId: string
}

export type CreditReverseResult =
  | { reversed: true; replay: boolean; entry: CreditEntry; balance: number }
  | { reversed: false }

/**
 * Prepaid credit ledger. Shares state with the ChargeStore it is implemented by, because a deposit
 * consumes a charge in the same transaction. Ids and `at` come from the caller.
 */
export interface CreditLedger {
  settleCredit(op: CreditSettleOp): Promise<CreditSettleResult>
  reverseCredit(op: CreditReverseOp): Promise<CreditReverseResult>
  /** `ttlMs` derives `expiresAt`; it defaults to CREDIT_TTL_SECONDS. */
  getCredit(merchantId: string, creditId: string, ttlMs?: number): Promise<CreditView | undefined>
  listCreditEntries(merchantId: string, creditId: string): Promise<CreditEntry[]>
}

export function isCreditLedger(store: ChargeStore): store is ChargeStore & CreditLedger {
  const s = store as Partial<CreditLedger>
  return (
    typeof s.settleCredit === "function" &&
    typeof s.reverseCredit === "function" &&
    typeof s.getCredit === "function" &&
    typeof s.listCreditEntries === "function"
  )
}

/** Outcome stored with a burned nonce: "ok", a refusal code, or "voided" for a reverse tombstone. */
export function isStoredRefusal(outcome: string): outcome is Px402ErrorCode {
  return outcome !== "ok" && outcome !== "voided" && isPx402ErrorCode(outcome)
}
