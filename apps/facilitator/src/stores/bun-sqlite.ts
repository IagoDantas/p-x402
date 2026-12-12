import { Database } from "bun:sqlite"
import { CREDIT_TTL_SECONDS, type Px402ErrorCode } from "@p-x402/core"
import {
  type ChargeRecord,
  type ChargeStore,
  type CreditEntry,
  type CreditEntryKind,
  type CreditLedger,
  type CreditRefusal,
  type CreditReverseOp,
  type CreditReverseResult,
  type CreditSettleOp,
  type CreditSettleResult,
  type CreditView,
  isStoredRefusal,
  UNPAID_CHARGE_RETENTION_MS,
  UNPAID_CHARGE_SWEEP_INTERVAL_MS,
  WEBHOOK_EVENT_RETENTION_MS,
} from "../store"

interface Row {
  id: string
  merchant_id: string
  pay_to: string
  amount: string
  resource_url: string
  description: string | null
  provider: string
  br_code: string
  br_code_base64: string | null
  expires_at: string
  created_at: number
  paid_at: number | null
  disputed_at: number | null
  refunded_at: number | null
  consumed_at: number | null
  consumed_key: string | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS charges (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  amount TEXT NOT NULL,
  resource_url TEXT NOT NULL,
  description TEXT,
  provider TEXT NOT NULL,
  br_code TEXT NOT NULL,
  br_code_base64 TEXT,
  expires_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  disputed_at INTEGER,
  refunded_at INTEGER,
  consumed_at INTEGER,
  consumed_key TEXT
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_events_received_at ON webhook_events (received_at);
CREATE INDEX IF NOT EXISTS charges_unpaid_created_at ON charges (created_at) WHERE paid_at IS NULL;
`

const CREDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS credits (
  credit_id   TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (merchant_id, public_key)
);
CREATE TABLE IF NOT EXISTS credit_entries (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  credit_id     TEXT NOT NULL REFERENCES credits (credit_id),
  kind          TEXT NOT NULL CHECK (kind IN ('deposit', 'debit', 'reversal')),
  amount        INTEGER NOT NULL CHECK ((kind = 'debit' AND amount < 0) OR (kind <> 'debit' AND amount > 0)),
  ref           TEXT NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  at            INTEGER NOT NULL
);
-- one charge is credited at most once, ever, across all credits and merchants
CREATE UNIQUE INDEX IF NOT EXISTS credit_entries_deposit_once ON credit_entries (ref) WHERE kind = 'deposit';
-- one debit per nonce per credit, forever; one reversal per debit
CREATE UNIQUE INDEX IF NOT EXISTS credit_entries_ref_once ON credit_entries (credit_id, kind, ref);
CREATE INDEX IF NOT EXISTS credit_entries_by_credit ON credit_entries (credit_id, seq);
CREATE TRIGGER IF NOT EXISTS credit_entries_no_update BEFORE UPDATE ON credit_entries
  BEGIN SELECT RAISE(ABORT, 'credit_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS credit_entries_no_delete BEFORE DELETE ON credit_entries
  BEGIN SELECT RAISE(ABORT, 'credit_entries is append-only'); END;
-- replay and idempotency store (bounded, see section 10)
CREATE TABLE IF NOT EXISTS credit_nonces (
  credit_id TEXT NOT NULL,
  nonce     TEXT NOT NULL,
  proof_ts  INTEGER NOT NULL,          -- ms
  idem_key  TEXT NOT NULL,             -- '' for a tombstone written by reverse
  outcome   TEXT NOT NULL,             -- 'ok' | a CreditRefusal | 'voided'
  debit_id  TEXT,
  PRIMARY KEY (credit_id, nonce)
);
CREATE INDEX IF NOT EXISTS credit_nonces_proof_ts ON credit_nonces (proof_ts);
`

interface EntryRow {
  seq: number
  id: string
  credit_id: string
  kind: CreditEntryKind
  amount: number
  ref: string
  balance_after: number
  at: number
}

interface CreditRow {
  credit_id: string
  merchant_id: string
  public_key: string
  created_at: number
}

function toEntry(row: EntryRow): CreditEntry {
  return {
    id: row.id,
    seq: row.seq,
    creditId: row.credit_id,
    kind: row.kind,
    amount: row.amount,
    ref: row.ref,
    balanceAfter: row.balance_after,
    at: row.at,
  }
}

function toRecord(row: Row): ChargeRecord {
  const record: ChargeRecord = {
    id: row.id,
    merchantId: row.merchant_id,
    payTo: row.pay_to,
    amount: row.amount,
    resourceUrl: row.resource_url,
    provider: row.provider,
    brCode: row.br_code,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    paidAt: row.paid_at,
    disputedAt: row.disputed_at,
    refundedAt: row.refunded_at,
    consumedAt: row.consumed_at,
    consumedKey: row.consumed_key,
  }
  if (row.description !== null) record.description = row.description
  if (row.br_code_base64 !== null) record.brCodeBase64 = row.br_code_base64
  return record
}

/** SQLite store (bun:sqlite). Pass ":memory:" for tests. */
export function bunSqliteStore(path: string): ChargeStore & CreditLedger {
  const db = new Database(path, { create: true, strict: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA busy_timeout = 5000")
  db.run(SCHEMA)
  db.run(CREDIT_SCHEMA)

  const insert = db.query(
    `INSERT INTO charges (id, merchant_id, pay_to, amount, resource_url, description, provider, br_code,
       br_code_base64, expires_at, created_at, paid_at, disputed_at, refunded_at, consumed_at,
       consumed_key)
     VALUES ($id, $merchantId, $payTo, $amount, $resourceUrl, $description, $provider, $brCode,
       $brCodeBase64, $expiresAt, $createdAt, $paidAt, $disputedAt, $refundedAt, $consumedAt,
       $consumedKey)`,
  )
  const select = db.query<Row, { id: string }>("SELECT * FROM charges WHERE id = $id")
  const setOnce = (column: string) =>
    db.query(`UPDATE charges SET ${column} = $at WHERE id = $id AND ${column} IS NULL`)
  const paid = setOnce("paid_at")
  const disputed = setOnce("disputed_at")
  const refunded = setOnce("refunded_at")
  const consumed = db.query(
    `UPDATE charges SET consumed_at = $at, consumed_key = $key
     WHERE id = $id AND consumed_at IS NULL AND disputed_at IS NULL AND refunded_at IS NULL`,
  )
  const event = db.query("INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES ($id, $at)")
  const pruneEvents = db.query("DELETE FROM webhook_events WHERE received_at < $cutoff")
  // Never paid, consumed, disputed, refunded or credited; created and expired before the cutoff.
  // An expiry SQLite cannot parse gives NULL, so the row is kept.
  const pruneUnpaid = db.query(
    `DELETE FROM charges
     WHERE paid_at IS NULL AND consumed_at IS NULL AND disputed_at IS NULL AND refunded_at IS NULL
       AND created_at < $cutoff
       AND (julianday(expires_at) - 2440587.5) * 86400000 < $cutoff
       AND NOT EXISTS (
         SELECT 1 FROM credit_entries e WHERE e.kind = 'deposit' AND e.ref = charges.id)`,
  )
  let lastChargeSweep = Number.NEGATIVE_INFINITY
  const forgetEvent = db.query("DELETE FROM webhook_events WHERE id = $id")

  const pruneNonces = db.query("DELETE FROM credit_nonces WHERE proof_ts < $cutoff")
  const selectNonce = db.query<
    { idem_key: string; outcome: string; debit_id: string | null },
    { c: string; n: string }
  >("SELECT idem_key, outcome, debit_id FROM credit_nonces WHERE credit_id = $c AND nonce = $n")
  const insertNonce = db.query(
    `INSERT INTO credit_nonces (credit_id, nonce, proof_ts, idem_key, outcome, debit_id)
     VALUES ($c, $n, $proofTs, $idemKey, $outcome, $debitId)`,
  )
  const insertTombstone = db.query(
    `INSERT OR IGNORE INTO credit_nonces (credit_id, nonce, proof_ts, idem_key, outcome, debit_id)
     VALUES ($c, $n, $proofTs, '', 'voided', NULL)`,
  )
  const selectCredit = db.query<CreditRow, { c: string }>(
    "SELECT * FROM credits WHERE credit_id = $c",
  )
  const insertCredit = db.query(
    `INSERT OR IGNORE INTO credits (credit_id, merchant_id, public_key, created_at)
     VALUES ($c, $m, $k, $at)`,
  )
  const selectEntryById = db.query<EntryRow, { id: string }>(
    "SELECT * FROM credit_entries WHERE id = $id",
  )
  const selectEntryByRef = db.query<EntryRow, { c: string; kind: CreditEntryKind; ref: string }>(
    "SELECT * FROM credit_entries WHERE credit_id = $c AND kind = $kind AND ref = $ref",
  )
  const selectDepositByCharge = db.query<EntryRow, { chargeId: string }>(
    "SELECT * FROM credit_entries WHERE kind = 'deposit' AND ref = $chargeId",
  )
  const selectEntries = db.query<EntryRow, { c: string }>(
    "SELECT * FROM credit_entries WHERE credit_id = $c ORDER BY seq",
  )
  const selectBalance = db.query<{ balance: number }, { c: string }>(
    "SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c",
  )
  const selectLastDeposit = db.query<{ last: number | null }, { c: string }>(
    "SELECT MAX(at) AS last FROM credit_entries WHERE credit_id = $c AND kind = 'deposit'",
  )
  const selectFrozen = db.query<{ frozen: number }, { c: string }>(
    `SELECT EXISTS (SELECT 1 FROM credit_entries d JOIN charges ch ON ch.id = d.ref
                    WHERE d.credit_id = $c AND d.kind = 'deposit'
                      AND (ch.disputed_at IS NOT NULL OR ch.refunded_at IS NOT NULL)) AS frozen`,
  )
  const consumeForCredit = db.query(
    `UPDATE charges SET consumed_at = $at, consumed_key = 'credit:' || $c
     WHERE id = $chargeId AND merchant_id = $m
       AND consumed_at IS NULL AND disputed_at IS NULL AND refunded_at IS NULL`,
  )
  const insertDeposit = db.query(
    `INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
     SELECT $depositId, $c, 'deposit', $amount, $chargeId, b.balance + $amount, $at
     FROM (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b`,
  )
  const insertDebit = db.query(
    `INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
     SELECT $debitId, $c, 'debit', -$price, $nonce, b.balance - $price, $at
     FROM (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b
     WHERE b.balance >= $price
       AND EXISTS (SELECT 1 FROM credits WHERE credit_id = $c AND merchant_id = $m)
       AND (SELECT MAX(at) FROM credit_entries WHERE credit_id = $c AND kind = 'deposit') + $ttlMs > $at
       AND NOT EXISTS (SELECT 1 FROM credit_entries d JOIN charges ch ON ch.id = d.ref
                       WHERE d.credit_id = $c AND d.kind = 'deposit'
                         AND (ch.disputed_at IS NOT NULL OR ch.refunded_at IS NOT NULL))`,
  )
  const insertReversal = db.query(
    `INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
     SELECT $entryId, $c, 'reversal', -d.amount, $nonce, b.balance - d.amount, $at
     FROM credit_entries d, (SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE credit_id = $c) AS b
     WHERE d.credit_id = $c AND d.kind = 'debit' AND d.ref = $nonce`,
  )

  const balanceOf = (c: string) => selectBalance.get({ c })?.balance ?? 0
  /** NaN without a deposit, so `expiresAt > at` is false, as in the debit's WHERE. */
  const expiresAtOf = (c: string, ttlMs: number) => {
    const last = selectLastDeposit.get({ c })?.last
    return last === null || last === undefined ? Number.NaN : last + ttlMs
  }
  const frozenOf = (c: string) => selectFrozen.get({ c })?.frozen === 1
  const entryById = (id: string) => {
    const row = selectEntryById.get({ id })
    return row ? toEntry(row) : undefined
  }

  // Business refusals are returned, never thrown, so the nonce row commits with them. Anything
  // thrown rolls the whole transaction back.
  const settleTx = db.transaction((op: CreditSettleOp): CreditSettleResult => {
    const c = op.creditId
    if (!Number.isSafeInteger(op.price) || op.price <= 0) throw new Error("invalid credit price")

    pruneNonces.run({ cutoff: op.at - op.nonceRetentionMs })

    const refuse = (reason: CreditRefusal | Px402ErrorCode): CreditSettleResult =>
      selectCredit.get({ c })
        ? {
            ok: false,
            reason,
            credit: { balance: balanceOf(c), expiresAt: expiresAtOf(c, op.ttlMs) },
          }
        : { ok: false, reason }
    const depositEntry = () => {
      if (!op.deposit) return undefined
      const row = selectDepositByCharge.get({ chargeId: op.deposit.chargeId })
      return row && row.credit_id === c ? toEntry(row) : undefined
    }
    const record = (outcome: string, debitId: string | null) => {
      insertNonce.run({
        c,
        n: op.nonce,
        proofTs: op.proofTs,
        idemKey: op.idemKey,
        outcome,
        debitId,
      })
    }

    // The nonce row answers first: a same-key retry of a committed debit gets its stored answer
    // even when it reaches the store after the proof left the window.
    const seen = selectNonce.get({ c, n: op.nonce })
    if (seen) {
      if (seen.idem_key !== op.idemKey) return refuse("credit_proof_replayed")
      if (seen.outcome === "ok") {
        const debit = seen.debit_id === null ? undefined : entryById(seen.debit_id)
        if (debit?.kind !== "debit" || debit.creditId !== c) {
          throw new Error("credit nonce points at a missing debit")
        }
        const deposit = depositEntry()
        return {
          ok: true,
          replay: true,
          debit,
          balance: debit.balanceAfter,
          expiresAt: expiresAtOf(c, op.ttlMs),
          ...(deposit ? { deposit } : {}),
        }
      }
      if (!isStoredRefusal(seen.outcome)) throw new Error("unknown credit nonce outcome")
      return refuse(seen.outcome)
    }

    if (op.proofTs < op.at - op.windowMs || op.proofTs > op.at + op.windowMs) {
      return refuse("credit_proof_expired")
    }

    // Reachable only when the clock went back past the nonce retention: credit_entries_ref_once
    // would reject the debit anyway; refusing here answers instead of throwing.
    if (selectEntryByRef.get({ c, kind: "debit", ref: op.nonce })) {
      record("credit_proof_replayed", null)
      return refuse("credit_proof_replayed")
    }

    if (op.preRefusal !== undefined) {
      record(op.preRefusal, null)
      return refuse(op.preRefusal)
    }

    if (op.deposit) {
      const { chargeId, amount, entryId } = op.deposit
      const existing = selectDepositByCharge.get({ chargeId })
      if (existing && existing.credit_id !== c) {
        record("charge_already_consumed", null)
        return refuse("charge_already_consumed")
      }
      if (!existing) {
        if (selectCredit.get({ c }) && frozenOf(c)) {
          record("credit_frozen", null)
          return refuse("credit_frozen")
        }
        const consumed = consumeForCredit.run({ at: op.at, c, chargeId, m: op.merchantId })
        if (consumed.changes !== 1) {
          const charge = select.get({ id: chargeId })
          const reason: CreditRefusal =
            !charge || charge.merchant_id !== op.merchantId
              ? "charge_not_found"
              : charge.refunded_at !== null
                ? "charge_refunded"
                : charge.disputed_at !== null
                  ? "charge_disputed"
                  : charge.consumed_at !== null
                    ? "charge_already_consumed"
                    : "charge_not_found"
          record(reason, null)
          return refuse(reason)
        }
        insertCredit.run({ c, m: op.merchantId, k: op.publicKey, at: op.at })
        const owner = selectCredit.get({ c })
        if (owner?.merchant_id !== op.merchantId || owner.public_key !== op.publicKey) {
          // Rolls back the consume: a creditId names one key at one merchant.
          throw new Error("credit id does not match its merchant and key")
        }
        insertDeposit.run({ depositId: entryId, c, amount, chargeId, at: op.at })
      }
    }

    const debited = insertDebit.run({
      debitId: op.debitId,
      c,
      price: op.price,
      nonce: op.nonce,
      at: op.at,
      m: op.merchantId,
      ttlMs: op.ttlMs,
    })
    if (debited.changes !== 1) {
      const credit = selectCredit.get({ c })
      const reason: CreditRefusal =
        !credit || credit.merchant_id !== op.merchantId
          ? "credit_not_found"
          : frozenOf(c)
            ? "credit_frozen"
            : !(expiresAtOf(c, op.ttlMs) > op.at)
              ? "credit_expired"
              : "credit_insufficient"
      record(reason, null)
      return refuse(reason)
    }
    const debit = entryById(op.debitId)
    if (!debit) throw new Error("debit entry vanished")
    record("ok", debit.id)
    const deposit = depositEntry()
    return {
      ok: true,
      replay: false,
      debit,
      balance: debit.balanceAfter,
      expiresAt: expiresAtOf(c, op.ttlMs),
      ...(deposit ? { deposit } : {}),
    }
  })

  // One read transaction, so balance, frozen and expiry come from the same snapshot.
  const creditViewTx = db.transaction(
    (merchantId: string, creditId: string, ttlMs: number): CreditView | undefined => {
      const row = selectCredit.get({ c: creditId })
      if (!row || row.merchant_id !== merchantId) return undefined
      return {
        creditId: row.credit_id,
        merchantId: row.merchant_id,
        publicKey: row.public_key,
        createdAt: row.created_at,
        balance: balanceOf(creditId),
        frozen: frozenOf(creditId),
        expiresAt: expiresAtOf(creditId, ttlMs),
      }
    },
  )

  const reverseTx = db.transaction((op: CreditReverseOp): CreditReverseResult => {
    const c = op.creditId
    const row = selectNonce.get({ c, n: op.nonce })
    const debit = selectEntryByRef.get({ c, kind: "debit", ref: op.nonce })
    if (debit) {
      // Only the attempt that made the debit may undo it: a replayed proof whose own settle
      // failed must not give back a debit an earlier, delivered request made.
      const own =
        (op.debitId !== undefined && op.debitId === debit.id) ||
        (op.idemKey !== "" && row?.idem_key === op.idemKey && row.debit_id === debit.id)
      if (!own) return { reversed: false }
      const done = selectEntryByRef.get({ c, kind: "reversal", ref: op.nonce })
      if (done) return { reversed: true, replay: true, entry: toEntry(done), balance: balanceOf(c) }
      insertReversal.run({ entryId: op.entryId, c, nonce: op.nonce, at: op.at })
      const entry = entryById(op.entryId)
      if (!entry) throw new Error("reversal entry vanished")
      return { reversed: true, replay: false, entry, balance: entry.balanceAfter }
    }
    insertTombstone.run({ c, n: op.nonce, proofTs: op.proofTs })
    return { reversed: false }
  })

  return {
    async insert(r) {
      insert.run({
        id: r.id,
        merchantId: r.merchantId,
        payTo: r.payTo,
        amount: r.amount,
        resourceUrl: r.resourceUrl,
        description: r.description ?? null,
        provider: r.provider,
        brCode: r.brCode,
        brCodeBase64: r.brCodeBase64 ?? null,
        expiresAt: r.expiresAt,
        createdAt: r.createdAt,
        paidAt: r.paidAt,
        disputedAt: r.disputedAt,
        refundedAt: r.refundedAt,
        consumedAt: r.consumedAt,
        consumedKey: r.consumedKey,
      })
      if (r.createdAt - lastChargeSweep >= UNPAID_CHARGE_SWEEP_INTERVAL_MS) {
        lastChargeSweep = r.createdAt
        pruneUnpaid.run({ cutoff: r.createdAt - UNPAID_CHARGE_RETENTION_MS })
      }
    },
    async get(id) {
      const row = select.get({ id })
      return row ? toRecord(row) : undefined
    },
    async markPaid(id, at) {
      paid.run({ id, at })
    },
    async markDisputed(id, at) {
      disputed.run({ id, at })
    },
    async markRefunded(id, at) {
      refunded.run({ id, at })
    },
    async consume(id, at, key) {
      return consumed.run({ id, at, key: key ?? null }).changes === 1
    },
    async recordWebhookEvent(eventId, at) {
      // Prune first so an id past retention is recorded as new.
      pruneEvents.run({ cutoff: at - WEBHOOK_EVENT_RETENTION_MS })
      return event.run({ id: eventId, at }).changes === 1
    },
    async forgetWebhookEvent(eventId) {
      forgetEvent.run({ id: eventId })
    },
    async settleCredit(op) {
      return settleTx.immediate(op)
    },
    async reverseCredit(op) {
      return reverseTx.immediate(op)
    },
    async getCredit(merchantId, creditId, ttlMs = CREDIT_TTL_SECONDS * 1000) {
      return creditViewTx(merchantId, creditId, ttlMs)
    },
    async listCreditEntries(merchantId, creditId) {
      const row = selectCredit.get({ c: creditId })
      if (!row || row.merchant_id !== merchantId) return []
      return selectEntries.all({ c: creditId }).map(toEntry)
    },
  }
}
