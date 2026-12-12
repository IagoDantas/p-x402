import { CREDIT_TTL_SECONDS, type Px402ErrorCode } from "@p-x402/core"
import {
  type ChargeRecord,
  type ChargeStore,
  type CreditEntry,
  type CreditEntryKind,
  type CreditLedger,
  type CreditRefusal,
  type CreditSettleOp,
  type CreditSettleResult,
  isStoredRefusal,
  UNPAID_CHARGE_RETENTION_MS,
  UNPAID_CHARGE_SWEEP_INTERVAL_MS,
  WEBHOOK_EVENT_RETENTION_MS,
} from "../store"

/** Old webhook event ids are swept at most once per this many inserts. */
const SWEEP_EVERY = 1000

interface NonceRow {
  proofTs: number
  idemKey: string
  outcome: string
  debitId: string | null
}

const copy = (entry: CreditEntry): CreditEntry => ({ ...entry })

/**
 * In-process store. Every mutation is synchronous inside the call (no await between reading and
 * writing), so check-and-set is atomic; the credit ledger relies on the same property.
 */
export function memoryStore(): ChargeStore & CreditLedger {
  const charges = new Map<string, ChargeRecord>()
  const events = new Map<string, number>()
  let insertsSinceSweep = 0
  let lastChargeSweep = Number.NEGATIVE_INFINITY

  const credits = new Map<string, { merchantId: string; publicKey: string; createdAt: number }>()
  const entries = new Map<string, CreditEntry[]>()
  const depositByCharge = new Map<string, CreditEntry>()
  const refs = new Set<string>()
  const nonces = new Map<string, NonceRow>()
  let seq = 0

  const refKey = (creditId: string, kind: CreditEntryKind, ref: string) =>
    `${creditId}\n${kind}\n${ref}`
  const nonceKey = (creditId: string, nonce: string) => `${creditId}\n${nonce}`
  const entriesOf = (creditId: string): readonly CreditEntry[] => entries.get(creditId) ?? []

  function balanceOf(creditId: string): number {
    let sum = 0
    for (const entry of entriesOf(creditId)) sum += entry.amount
    return sum
  }

  /** NaN when the credit has no deposit, so `expiresAt > at` is false, as SQL's NULL is. */
  function expiresAtOf(creditId: string, ttlMs: number): number {
    let last: number | undefined
    for (const entry of entriesOf(creditId)) {
      if (entry.kind === "deposit" && (last === undefined || entry.at > last)) last = entry.at
    }
    return last === undefined ? Number.NaN : last + ttlMs
  }

  function frozenOf(creditId: string): boolean {
    for (const entry of entriesOf(creditId)) {
      if (entry.kind !== "deposit") continue
      const charge = charges.get(entry.ref)
      if (charge && (charge.disputedAt !== null || charge.refundedAt !== null)) return true
    }
    return false
  }

  // The SQL store's unique indexes and CHECKs, as assertions: a violation is a bug, so it throws.
  function append(
    creditId: string,
    kind: CreditEntryKind,
    id: string,
    amount: number,
    ref: string,
    at: number,
  ): CreditEntry {
    const key = refKey(creditId, kind, ref)
    if (refs.has(key)) throw new Error(`credit entry ${kind} ${ref} already exists`)
    if (kind === "deposit" && depositByCharge.has(ref)) {
      throw new Error(`charge ${ref} already credited`)
    }
    if (!Number.isSafeInteger(amount) || (kind === "debit" ? amount >= 0 : amount <= 0)) {
      throw new Error(`invalid ${kind} amount ${amount}`)
    }
    const balanceAfter = balanceOf(creditId) + amount
    if (balanceAfter < 0) throw new Error("credit balance would go below zero")
    const entry: CreditEntry = { id, seq: ++seq, creditId, kind, amount, ref, balanceAfter, at }
    const list = entries.get(creditId)
    if (list) list.push(entry)
    else entries.set(creditId, [entry])
    refs.add(key)
    if (kind === "deposit") depositByCharge.set(ref, entry)
    return entry
  }

  function findEntry(creditId: string, kind: CreditEntryKind, ref: string) {
    return entriesOf(creditId).find((e) => e.kind === kind && e.ref === ref)
  }

  function settleCredit(op: CreditSettleOp): CreditSettleResult {
    const c = op.creditId
    if (!Number.isSafeInteger(op.price) || op.price <= 0) throw new Error("invalid credit price")

    const cutoff = op.at - op.nonceRetentionMs
    for (const [key, row] of nonces) {
      if (row.proofTs < cutoff) nonces.delete(key)
    }

    const state = () =>
      credits.has(c) ? { balance: balanceOf(c), expiresAt: expiresAtOf(c, op.ttlMs) } : undefined
    const refuse = (reason: CreditRefusal | Px402ErrorCode): CreditSettleResult => {
      const credit = state()
      return credit ? { ok: false, reason, credit } : { ok: false, reason }
    }
    const depositEntry = () => {
      if (!op.deposit) return undefined
      const entry = depositByCharge.get(op.deposit.chargeId)
      return entry && entry.creditId === c ? copy(entry) : undefined
    }

    // The nonce row answers first: a same-key retry of a committed debit gets its stored answer
    // even when it reaches the store after the proof left the window.
    const seen = nonces.get(nonceKey(c, op.nonce))
    if (seen) {
      if (seen.idemKey !== op.idemKey) return refuse("credit_proof_replayed")
      if (seen.outcome === "ok") {
        const debit = entriesOf(c).find((e) => e.id === seen.debitId && e.kind === "debit")
        if (!debit) throw new Error("credit nonce points at a missing debit")
        const deposit = depositEntry()
        return {
          ok: true,
          replay: true,
          debit: copy(debit),
          balance: debit.balanceAfter,
          expiresAt: expiresAtOf(c, op.ttlMs),
          ...(deposit ? { deposit } : {}),
        }
      }
      if (!isStoredRefusal(seen.outcome)) throw new Error(`unknown credit nonce outcome`)
      return refuse(seen.outcome)
    }

    if (op.proofTs < op.at - op.windowMs || op.proofTs > op.at + op.windowMs) {
      return refuse("credit_proof_expired")
    }

    const record = (outcome: string, debitId: string | null) => {
      nonces.set(nonceKey(c, op.nonce), {
        proofTs: op.proofTs,
        idemKey: op.idemKey,
        outcome,
        debitId,
      })
    }

    // Reachable only when the clock went back past the nonce retention: credit_entries_ref_once
    // still holds, and refusing here keeps a deposit from being applied before the debit fails.
    if (refs.has(refKey(c, "debit", op.nonce))) {
      record("credit_proof_replayed", null)
      return refuse("credit_proof_replayed")
    }

    if (op.preRefusal !== undefined) {
      record(op.preRefusal, null)
      return refuse(op.preRefusal)
    }

    if (op.deposit) {
      const { chargeId, amount, entryId } = op.deposit
      const existing = depositByCharge.get(chargeId)
      if (existing && existing.creditId !== c) {
        record("charge_already_consumed", null)
        return refuse("charge_already_consumed")
      }
      if (!existing) {
        const owner = credits.get(c)
        // The SQL store's UNIQUE (merchant_id, public_key): a creditId names one key at one merchant.
        if (owner && (owner.merchantId !== op.merchantId || owner.publicKey !== op.publicKey)) {
          throw new Error("credit id does not match its merchant and key")
        }
        if (owner && frozenOf(c)) {
          record("credit_frozen", null)
          return refuse("credit_frozen")
        }
        const charge = charges.get(chargeId)
        if (
          !charge ||
          charge.merchantId !== op.merchantId ||
          charge.consumedAt !== null ||
          charge.disputedAt !== null ||
          charge.refundedAt !== null
        ) {
          const reason: CreditRefusal =
            !charge || charge.merchantId !== op.merchantId
              ? "charge_not_found"
              : charge.refundedAt !== null
                ? "charge_refunded"
                : charge.disputedAt !== null
                  ? "charge_disputed"
                  : "charge_already_consumed"
          record(reason, null)
          return refuse(reason)
        }
        charge.consumedAt = op.at
        charge.consumedKey = `credit:${c}`
        if (!credits.has(c)) {
          credits.set(c, { merchantId: op.merchantId, publicKey: op.publicKey, createdAt: op.at })
        }
        append(c, "deposit", entryId, amount, chargeId, op.at)
      }
    }

    const credit = credits.get(c)
    const exists = credit !== undefined && credit.merchantId === op.merchantId
    const balance = balanceOf(c)
    const expired = !(expiresAtOf(c, op.ttlMs) > op.at)
    const frozen = frozenOf(c)
    if (!(exists && balance >= op.price && !expired && !frozen)) {
      const reason: CreditRefusal = !exists
        ? "credit_not_found"
        : frozen
          ? "credit_frozen"
          : expired
            ? "credit_expired"
            : "credit_insufficient"
      record(reason, null)
      return refuse(reason)
    }
    const debit = append(c, "debit", op.debitId, -op.price, op.nonce, op.at)
    record("ok", debit.id)
    const deposit = depositEntry()
    return {
      ok: true,
      replay: false,
      debit: copy(debit),
      balance: debit.balanceAfter,
      expiresAt: expiresAtOf(c, op.ttlMs),
      ...(deposit ? { deposit } : {}),
    }
  }

  function pruneUnpaid(at: number) {
    if (at - lastChargeSweep < UNPAID_CHARGE_SWEEP_INTERVAL_MS) return
    lastChargeSweep = at
    const cutoff = at - UNPAID_CHARGE_RETENTION_MS
    for (const [id, r] of charges) {
      if (r.paidAt !== null || r.consumedAt !== null) continue
      if (r.disputedAt !== null || r.refundedAt !== null) continue
      // An unparsable expiry is NaN, and NaN < cutoff is false: kept.
      if (r.createdAt >= cutoff || !(Date.parse(r.expiresAt) < cutoff)) continue
      if (depositByCharge.has(id)) continue
      charges.delete(id)
    }
  }

  function setOnce(
    id: string,
    field: "paidAt" | "disputedAt" | "refundedAt" | "consumedAt",
    at: number,
  ): ChargeRecord | undefined {
    const record = charges.get(id)
    if (!record || record[field] !== null) return undefined
    record[field] = at
    return record
  }

  function sweep(at: number) {
    const cutoff = at - WEBHOOK_EVENT_RETENTION_MS
    for (const [id, receivedAt] of events) {
      if (receivedAt < cutoff) events.delete(id)
    }
  }

  return {
    async insert(record) {
      if (charges.has(record.id)) throw new Error(`charge ${record.id} already exists`)
      charges.set(record.id, { ...record })
      pruneUnpaid(record.createdAt)
    },
    async get(id) {
      const record = charges.get(id)
      return record ? { ...record } : undefined
    },
    async markPaid(id, at) {
      setOnce(id, "paidAt", at)
    },
    async markDisputed(id, at) {
      setOnce(id, "disputedAt", at)
    },
    async markRefunded(id, at) {
      setOnce(id, "refundedAt", at)
    },
    async consume(id, at, key) {
      const current = charges.get(id)
      if (current && (current.disputedAt !== null || current.refundedAt !== null)) return false
      const record = setOnce(id, "consumedAt", at)
      if (!record) return false
      record.consumedKey = key ?? null
      return true
    },
    async recordWebhookEvent(eventId, at) {
      const seenAt = events.get(eventId)
      // An id past retention counts as new even before the next sweep removes it.
      if (seenAt !== undefined && seenAt >= at - WEBHOOK_EVENT_RETENTION_MS) return false
      events.set(eventId, at)
      if (++insertsSinceSweep >= SWEEP_EVERY) {
        insertsSinceSweep = 0
        sweep(at)
      }
      return true
    },
    async forgetWebhookEvent(eventId) {
      events.delete(eventId)
    },
    async settleCredit(op) {
      return settleCredit(op)
    },
    async reverseCredit(op) {
      const c = op.creditId
      const key = nonceKey(c, op.nonce)
      const row = nonces.get(key)
      const debit = findEntry(c, "debit", op.nonce)
      if (debit) {
        // Only the attempt that made the debit may undo it: a replayed proof whose own settle
        // failed must not give back a debit an earlier, delivered request made.
        const own =
          (op.debitId !== undefined && op.debitId === debit.id) ||
          (op.idemKey !== "" && row?.idemKey === op.idemKey && row.debitId === debit.id)
        if (!own) return { reversed: false }
        const reversal = findEntry(c, "reversal", op.nonce)
        if (reversal)
          return { reversed: true, replay: true, entry: copy(reversal), balance: balanceOf(c) }
        const entry = append(c, "reversal", op.entryId, -debit.amount, op.nonce, op.at)
        return { reversed: true, replay: false, entry: copy(entry), balance: entry.balanceAfter }
      }
      if (!row) {
        nonces.set(key, { proofTs: op.proofTs, idemKey: "", outcome: "voided", debitId: null })
      }
      return { reversed: false }
    },
    async getCredit(merchantId, creditId, ttlMs = CREDIT_TTL_SECONDS * 1000) {
      const credit = credits.get(creditId)
      if (!credit || credit.merchantId !== merchantId) return undefined
      return {
        creditId,
        ...credit,
        balance: balanceOf(creditId),
        frozen: frozenOf(creditId),
        expiresAt: expiresAtOf(creditId, ttlMs),
      }
    },
    async listCreditEntries(merchantId, creditId) {
      if (credits.get(creditId)?.merchantId !== merchantId) return []
      return entriesOf(creditId).map(copy)
    },
  }
}
