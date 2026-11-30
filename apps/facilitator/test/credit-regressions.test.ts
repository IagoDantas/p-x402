import { describe, expect, test } from "bun:test"
import type {
  ChargeRecord,
  ChargeStore,
  CreditLedger,
  CreditReverseOp,
  CreditSettleOp,
  CreditSettleResult,
} from "../src/store"
import { bunSqliteStore } from "../src/stores/bun-sqlite"
import { memoryStore } from "../src/stores/memory"

type Store = ChargeStore & CreditLedger

const T0 = Date.parse("2026-11-30T12:00:00.000Z")
const WINDOW_MS = 60_000
const RETENTION_MS = WINDOW_MS + 300_000
const TTL_MS = 30 * 24 * 3600 * 1000
const CREDIT = `cr_${"A".repeat(43)}`

let ids = 0
const hex = () => (++ids).toString(16).padStart(32, "0")

function charge(id: string, amount = "2000"): ChargeRecord {
  return {
    id,
    merchantId: "loja1",
    payTo: "loja1",
    amount,
    resourceUrl: "https://api.example.com/",
    provider: "mock",
    brCode: "000201",
    expiresAt: new Date(T0 + 300_000).toISOString(),
    createdAt: T0,
    paidAt: T0,
    disputedAt: null,
    refundedAt: null,
    consumedAt: null,
    consumedKey: null,
  }
}

function op(overrides: Partial<CreditSettleOp> & { nonce: string }): CreditSettleOp {
  return {
    merchantId: "loja1",
    creditId: CREDIT,
    publicKey: CREDIT.slice(3),
    proofTs: T0,
    idemKey: `idem-${overrides.nonce}`,
    at: T0,
    windowMs: WINDOW_MS,
    nonceRetentionMs: RETENTION_MS,
    ttlMs: TTL_MS,
    price: 5,
    debitId: `dbt_${hex()}`,
    ...overrides,
  }
}

function reverseOp(overrides: Partial<CreditReverseOp> & { nonce: string; idemKey: string }) {
  return {
    merchantId: "loja1",
    creditId: CREDIT,
    proofTs: T0,
    at: T0,
    entryId: `rev_${hex()}`,
    ...overrides,
  }
}

function expectOk(result: CreditSettleResult) {
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`)
  return result
}

async function balance(store: Store) {
  return (await store.getCredit("loja1", CREDIT))?.balance
}

const backends: [string, () => Store][] = [
  ["memoryStore", memoryStore],
  ["bunSqliteStore(:memory:)", () => bunSqliteStore(":memory:")],
]

for (const [name, make] of backends) {
  describe(`credit regressions: ${name}`, () => {
    async function funded() {
      const store = make()
      await store.insert(charge("ch1"))
      expectOk(
        await store.settleCredit(
          op({
            nonce: "n-dep",
            deposit: { chargeId: "ch1", amount: 2000, entryId: `dep_${hex()}` },
          }),
        ),
      )
      return store
    }

    test("a same-key retry of a committed debit that arrives after the window gets the stored answer", async () => {
      const store = await funded()
      // The proof was signed 55 s behind facilitator time (inside the window) and committed.
      const first = expectOk(
        await store.settleCredit(op({ nonce: "n1", idemKey: "k1", proofTs: T0 - 55_000 })),
      )
      expect(first.balance).toBe(1990)
      // The answer was lost; the server retries with the same key once the proof left the window.
      const at = T0 + 10_000
      const retry = expectOk(
        await store.settleCredit(op({ nonce: "n1", idemKey: "k1", proofTs: T0 - 55_000, at })),
      )
      expect(retry.replay).toBe(true)
      expect(retry.debit.id).toBe(first.debit.id)
      expect(retry.balance).toBe(1990)
      // Another key still gets no second debit, and a fresh nonce outside the window is expired.
      expect(
        await store.settleCredit(op({ nonce: "n1", idemKey: "k2", proofTs: T0 - 55_000, at })),
      ).toMatchObject({ ok: false, reason: "credit_proof_replayed" })
      expect(
        await store.settleCredit(op({ nonce: "n2", idemKey: "k3", proofTs: T0 - 55_000, at })),
      ).toMatchObject({ ok: false, reason: "credit_proof_expired" })
      expect(await balance(store)).toBe(1990)
      const debits = (await store.listCreditEntries("loja1", CREDIT)).filter(
        (e) => e.kind === "debit",
      )
      expect(debits).toHaveLength(2)
    })

    test("a same-key retry of a deposit after the window replays it with its deposit entry", async () => {
      const store = make()
      await store.insert(charge("ch1"))
      const deposit = { chargeId: "ch1", amount: 2000, entryId: `dep_${hex()}` }
      const first = expectOk(
        await store.settleCredit(op({ nonce: "n1", idemKey: "k1", proofTs: T0 - 55_000, deposit })),
      )
      const retry = expectOk(
        await store.settleCredit(
          op({
            nonce: "n1",
            idemKey: "k1",
            proofTs: T0 - 55_000,
            at: T0 + 10_000,
            deposit: { ...deposit, entryId: `dep_${hex()}` },
          }),
        ),
      )
      expect(retry).toMatchObject({ replay: true, balance: 1995 })
      expect(retry.debit.id).toBe(first.debit.id)
      expect(retry.deposit?.id).toBe(first.deposit?.id ?? "missing")
    })

    test("a reversal under another attempt's key never gives back a delivered debit", async () => {
      const store = await funded()
      // Request 1 debits nonce n1 with key k1 and is delivered.
      const delivered = expectOk(await store.settleCredit(op({ nonce: "n1", idemKey: "k1" })))
      // Request 2 replays the same proof with key k2: refused, and its server then reverses.
      expect(await store.settleCredit(op({ nonce: "n1", idemKey: "k2" }))).toMatchObject({
        reason: "credit_proof_replayed",
      })
      expect(await store.reverseCredit(reverseOp({ nonce: "n1", idemKey: "k2" }))).toEqual({
        reversed: false,
      })
      // A forged debit id does not help either.
      expect(
        await store.reverseCredit(
          reverseOp({ nonce: "n1", idemKey: "k2", debitId: `dbt_${hex()}` }),
        ),
      ).toEqual({ reversed: false })
      expect(await balance(store)).toBe(1990)
      expect(
        (await store.listCreditEntries("loja1", CREDIT)).filter((e) => e.kind === "reversal"),
      ).toHaveLength(0)

      // The attempt that made the debit can still undo it, once.
      const own = await store.reverseCredit(reverseOp({ nonce: "n1", idemKey: "k1" }))
      expect(own).toMatchObject({ reversed: true, replay: false, balance: 1995 })
      const again = await store.reverseCredit(reverseOp({ nonce: "n1", idemKey: "k1" }))
      expect(again).toMatchObject({ reversed: true, replay: true, balance: 1995 })
      expect(delivered.debit.ref).toBe("n1")
    })

    test("after the nonce row is pruned only the debit id reverses the debit", async () => {
      const store = await funded()
      const debit = expectOk(await store.settleCredit(op({ nonce: "n1", idemKey: "k1" })))
      // A long handler: another settle prunes n1's row before the reversal comes.
      const later = T0 + RETENTION_MS + 1_000
      expectOk(await store.settleCredit(op({ nonce: "n2", proofTs: later, at: later })))
      expect(
        await store.reverseCredit(reverseOp({ nonce: "n1", idemKey: "k1", at: later })),
      ).toEqual({ reversed: false })
      expect(await balance(store)).toBe(1985)
      const reversed = await store.reverseCredit(
        reverseOp({ nonce: "n1", idemKey: "k1", debitId: debit.debit.id, at: later }),
      )
      expect(reversed).toMatchObject({ reversed: true, replay: false, balance: 1990 })
    })

    test("reverse with no debit still tombstones the nonce under any key", async () => {
      const store = await funded()
      expect(await store.reverseCredit(reverseOp({ nonce: "late", idemKey: "k1" }))).toEqual({
        reversed: false,
      })
      expect(await store.settleCredit(op({ nonce: "late", idemKey: "k1" }))).toMatchObject({
        reason: "credit_proof_replayed",
      })
      expect(await balance(store)).toBe(1995)
    })
  })
}
