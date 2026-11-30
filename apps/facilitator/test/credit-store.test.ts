import { Database } from "bun:sqlite"
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  ChargeRecord,
  ChargeStore,
  CreditLedger,
  CreditRefusal,
  CreditSettleOp,
  CreditSettleResult,
} from "../src/store"
import { isCreditLedger } from "../src/store"
import { bunSqliteStore } from "../src/stores/bun-sqlite"
import { memoryStore } from "../src/stores/memory"

type Store = ChargeStore & CreditLedger

const T0 = Date.parse("2026-11-30T12:00:00.000Z")
const WINDOW_MS = 60_000
const RETENTION_MS = WINDOW_MS + 300_000
const TTL_MS = 30 * 24 * 3600 * 1000
const CREDIT_A = `cr_${"A".repeat(43)}`
const CREDIT_B = `cr_${"B".repeat(43)}`

let ids = 0
const hex = () => (++ids).toString(16).padStart(32, "0")

function charge(id: string, amount = "2000", merchantId = "loja1"): ChargeRecord {
  return {
    id,
    merchantId,
    payTo: merchantId,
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
    creditId: CREDIT_A,
    publicKey: (overrides.creditId ?? CREDIT_A).slice(3),
    proofTs: overrides.at ?? T0,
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

function deposit(chargeId: string, amount = 2000) {
  return { chargeId, amount, entryId: `dep_${hex()}` }
}

function expectOk(result: CreditSettleResult) {
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`)
  return result
}

async function sumOf(store: Store, creditId = CREDIT_A, merchantId = "loja1") {
  const entries = await store.listCreditEntries(merchantId, creditId)
  return entries.reduce((sum, e) => sum + e.amount, 0)
}

/** I2: the stored balance is the sum and every balanceAfter is the prefix sum. */
async function expectConsistent(store: Store, creditId = CREDIT_A) {
  const entries = await store.listCreditEntries("loja1", creditId)
  let prefix = 0
  let seq = 0
  for (const entry of entries) {
    prefix += entry.amount
    expect(entry.balanceAfter).toBe(prefix)
    expect(entry.balanceAfter).toBeGreaterThanOrEqual(0)
    expect(entry.seq).toBeGreaterThan(seq)
    seq = entry.seq
  }
  const view = await store.getCredit("loja1", creditId)
  if (view) expect(view.balance).toBe(prefix)
}

const dirs: string[] = []
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDbPath() {
  const dir = await mkdtemp(join(tmpdir(), "px402-credit-"))
  dirs.push(dir)
  return join(dir, "facilitator.db")
}

const backends: [string, () => Store][] = [
  ["memoryStore", memoryStore],
  ["bunSqliteStore(:memory:)", () => bunSqliteStore(":memory:")],
]

for (const [name, make] of backends) {
  describe(`CreditLedger: ${name}`, () => {
    async function funded(amount = 2000) {
      const store = make()
      await store.insert(charge("ch1", String(amount)))
      const first = expectOk(
        await store.settleCredit(op({ nonce: "n-dep", deposit: deposit("ch1", amount) })),
      )
      return { store, first }
    }

    test("isCreditLedger recognises the store", () => {
      expect(isCreditLedger(make())).toBe(true)
    })

    test("deposit consumes the charge, credits it and debits the call in one step", async () => {
      const { store, first } = await funded()
      expect(first.replay).toBe(false)
      expect(first.balance).toBe(1995)
      expect(first.debit).toMatchObject({ kind: "debit", amount: -5, ref: "n-dep" })
      expect(first.deposit).toMatchObject({ kind: "deposit", amount: 2000, ref: "ch1" })
      expect(first.expiresAt).toBe(T0 + TTL_MS)
      const ch = await store.get("ch1")
      expect(ch?.consumedAt).toBe(T0)
      expect(ch?.consumedKey).toBe(`credit:${CREDIT_A}`)
      const view = await store.getCredit("loja1", CREDIT_A, TTL_MS)
      expect(view).toEqual({
        creditId: CREDIT_A,
        merchantId: "loja1",
        publicKey: "A".repeat(43),
        createdAt: T0,
        balance: 1995,
        frozen: false,
        expiresAt: T0 + TTL_MS,
      })
      const entries = await store.listCreditEntries("loja1", CREDIT_A)
      expect(entries.map((e) => [e.kind, e.amount, e.balanceAfter])).toEqual([
        ["deposit", 2000, 2000],
        ["debit", -5, 1995],
      ])
    })

    test("another merchant cannot read the credit", async () => {
      const { store } = await funded()
      expect(await store.getCredit("loja2", CREDIT_A)).toBeUndefined()
      expect(await store.listCreditEntries("loja2", CREDIT_A)).toEqual([])
    })

    test("returned entries are copies", async () => {
      const { store } = await funded()
      const entries = await store.listCreditEntries("loja1", CREDIT_A)
      const [firstEntry] = entries
      if (firstEntry) firstEntry.amount = 999_999
      expect(await sumOf(store)).toBe(1995)
    })

    test("voucher on an unknown credit: credit_not_found, no credit info", async () => {
      const store = make()
      expect(await store.settleCredit(op({ nonce: "n1" }))).toEqual({
        ok: false,
        reason: "credit_not_found",
      })
    })

    test("insufficient balance refuses and carries the credit state", async () => {
      const { store } = await funded(100)
      const result = await store.settleCredit(op({ nonce: "n2", price: 96 }))
      expect(result).toEqual({
        ok: false,
        reason: "credit_insufficient",
        credit: { balance: 95, expiresAt: T0 + TTL_MS },
      })
      expectOk(await store.settleCredit(op({ nonce: "n3", price: 95 })))
      expect(await sumOf(store)).toBe(0)
    })

    test("I1: 100 concurrent debits of 50 on 2000 → exactly 40", async () => {
      const store = make()
      await store.insert(charge("ch1", "2050"))
      expectOk(
        await store.settleCredit(op({ nonce: "n-dep", price: 50, deposit: deposit("ch1", 2050) })),
      )
      const results = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          store.settleCredit(op({ nonce: `n${i}`, price: 50 })),
        ),
      )
      expect(results.filter((r) => r.ok)).toHaveLength(40)
      expect(results.filter((r) => !r.ok && r.reason === "credit_insufficient")).toHaveLength(60)
      expect(await sumOf(store)).toBe(0)
      await expectConsistent(store)
    })

    test("I4: same nonce and key replays the stored debit; another key is credit_proof_replayed", async () => {
      const { store } = await funded()
      const a = expectOk(await store.settleCredit(op({ nonce: "n1", idemKey: "k1" })))
      const b = expectOk(await store.settleCredit(op({ nonce: "n1", idemKey: "k1" })))
      expect(b.replay).toBe(true)
      expect(b.debit).toEqual(a.debit)
      expect(b.balance).toBe(a.balance)
      expect(await store.settleCredit(op({ nonce: "n1", idemKey: "k2" }))).toMatchObject({
        ok: false,
        reason: "credit_proof_replayed",
      })
      expect(await sumOf(store)).toBe(1990)
      expect(await store.listCreditEntries("loja1", CREDIT_A)).toHaveLength(3)
    })

    test("I4: a refused proof stays refused after a top-up; its own retry gets the stored reason", async () => {
      const { store } = await funded(100)
      const refused = op({ nonce: "n1", idemKey: "k1", price: 200 })
      expect((await store.settleCredit(refused)).ok).toBe(false)
      await store.insert(charge("ch2", "2000"))
      expectOk(await store.settleCredit(op({ nonce: "n-top", deposit: deposit("ch2") })))
      expect(await store.settleCredit({ ...refused, idemKey: "k2" })).toMatchObject({
        reason: "credit_proof_replayed",
      })
      expect(await store.settleCredit(refused)).toMatchObject({ reason: "credit_insufficient" })
    })

    test("I3: a deposit replay into the same credit debits without crediting again", async () => {
      const { store } = await funded()
      const again = expectOk(await store.settleCredit(op({ nonce: "n2", deposit: deposit("ch1") })))
      expect(again.deposit?.ref).toBe("ch1")
      expect(again.balance).toBe(1990)
      const entries = await store.listCreditEntries("loja1", CREDIT_A)
      expect(entries.filter((e) => e.kind === "deposit")).toHaveLength(1)
    })

    test("I3: the same charge ×10 concurrently into one credit → 1 deposit, 10 debits", async () => {
      const store = make()
      await store.insert(charge("ch1"))
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.settleCredit(op({ nonce: `n${i}`, deposit: deposit("ch1") })),
        ),
      )
      expect(results.every((r) => r.ok)).toBe(true)
      const entries = await store.listCreditEntries("loja1", CREDIT_A)
      expect(entries.filter((e) => e.kind === "deposit")).toHaveLength(1)
      expect(entries.filter((e) => e.kind === "debit")).toHaveLength(10)
      expect(await sumOf(store)).toBe(1950)
    })

    test("I3: the same charge into another credit is charge_already_consumed", async () => {
      const { store } = await funded()
      expect(
        await store.settleCredit(op({ creditId: CREDIT_B, nonce: "n2", deposit: deposit("ch1") })),
      ).toEqual({ ok: false, reason: "charge_already_consumed" })
      expect(await store.getCredit("loja1", CREDIT_B)).toBeUndefined()
    })

    test("I3: a charge consumed per call cannot be deposited; a deposited one cannot be consumed", async () => {
      const store = make()
      await store.insert(charge("ch1"))
      await store.insert(charge("ch2"))
      expect(await store.consume("ch1", T0, "per-call-key")).toBe(true)
      expect(await store.settleCredit(op({ nonce: "n1", deposit: deposit("ch1") }))).toEqual({
        ok: false,
        reason: "charge_already_consumed",
      })
      expectOk(await store.settleCredit(op({ nonce: "n2", deposit: deposit("ch2") })))
      expect(await store.consume("ch2", T0, "any-key")).toBe(false)
    })

    test("deposit refusals from the charge flags, and the charge stays as it was", async () => {
      const store = make()
      await store.insert(charge("refunded"))
      await store.markRefunded("refunded", T0)
      await store.insert(charge("disputed"))
      await store.markDisputed("disputed", T0)
      await store.insert(charge("other", "2000", "loja2"))
      const cases: [string, CreditRefusal][] = [
        ["refunded", "charge_refunded"],
        ["disputed", "charge_disputed"],
        ["other", "charge_not_found"],
        ["missing", "charge_not_found"],
      ]
      for (const [chargeId, reason] of cases) {
        expect(
          await store.settleCredit(op({ nonce: `n-${chargeId}`, deposit: deposit(chargeId) })),
        ).toEqual({ ok: false, reason })
      }
      expect((await store.get("refunded"))?.consumedAt).toBeNull()
      expect((await store.get("other"))?.consumedAt).toBeNull()
      expect(await store.getCredit("loja1", CREDIT_A)).toBeUndefined()
    })

    test("I8: the store enforces the window itself and writes no nonce row", async () => {
      const store = make()
      for (const proofTs of [T0 - WINDOW_MS - 1, T0 + WINDOW_MS + 1]) {
        expect(await store.settleCredit(op({ nonce: "n1", proofTs }))).toEqual({
          ok: false,
          reason: "credit_proof_expired",
        })
      }
      // Not burned: the same nonce inside the window reaches the ledger.
      expect(
        await store.settleCredit(op({ nonce: "n1", proofTs: T0 - WINDOW_MS, idemKey: "k9" })),
      ).toEqual({ ok: false, reason: "credit_not_found" })
      expect(await store.settleCredit(op({ nonce: "n1", idemKey: "k10" }))).toMatchObject({
        reason: "credit_proof_replayed",
      })
    })

    test("I9: nonce rows older than window + slack are pruned", async () => {
      const store = make()
      expect((await store.settleCredit(op({ nonce: "old" }))).ok).toBe(false)
      const later = T0 + RETENTION_MS + 1
      await store.settleCredit(op({ nonce: "trigger", at: later, proofTs: later }))
      // A widened window lets the old proof reach the nonce lookup: the row is gone.
      expect(
        await store.settleCredit(
          op({ nonce: "old", idemKey: "other", at: later, windowMs: RETENTION_MS * 2 }),
        ),
      ).toEqual({ ok: false, reason: "credit_not_found" })
    })

    test("a pruned nonce that already debited is still credit_proof_replayed", async () => {
      const { store } = await funded()
      await store.insert(charge("ch2"))
      const later = T0 + RETENTION_MS + 1
      await store.settleCredit(op({ nonce: "trigger", at: later, proofTs: later }))
      // A widened window stands in for a clock that moved back past the retention.
      const replay = op({
        nonce: "n-dep",
        idemKey: "other",
        at: later,
        windowMs: RETENTION_MS * 2,
        deposit: deposit("ch2"),
      })
      expect(await store.settleCredit(replay)).toMatchObject({ reason: "credit_proof_replayed" })
      expect((await store.get("ch2"))?.consumedAt).toBeNull()
      expect(await sumOf(store)).toBe(1990)
    })

    test("preRefusal burns the nonce and writes nothing else", async () => {
      const store = make()
      await store.insert(charge("ch1"))
      const pending = op({
        nonce: "n1",
        idemKey: "k1",
        deposit: deposit("ch1"),
        preRefusal: "settlement_pending",
      })
      expect(await store.settleCredit(pending)).toEqual({
        ok: false,
        reason: "settlement_pending",
      })
      expect((await store.get("ch1"))?.consumedAt).toBeNull()
      expect(await store.getCredit("loja1", CREDIT_A)).toBeUndefined()
      // The same request without the refusal (the Pix landed) is a replay now.
      const { preRefusal: _, ...paid } = pending
      expect(await store.settleCredit({ ...paid, idemKey: "k2" })).toMatchObject({
        reason: "credit_proof_replayed",
      })
      expect(await store.settleCredit(paid)).toMatchObject({ reason: "settlement_pending" })
      expect((await store.get("ch1"))?.consumedAt).toBeNull()
    })

    test("I10: a frozen credit refuses debits, and a top-up is refused before consuming", async () => {
      const { store } = await funded()
      await store.markDisputed("ch1", T0)
      expect(await store.settleCredit(op({ nonce: "n2" }))).toMatchObject({
        ok: false,
        reason: "credit_frozen",
        credit: { balance: 1995 },
      })
      expect((await store.getCredit("loja1", CREDIT_A))?.frozen).toBe(true)
      await store.insert(charge("ch2"))
      expect(await store.settleCredit(op({ nonce: "n3", deposit: deposit("ch2") }))).toMatchObject({
        reason: "credit_frozen",
      })
      expect((await store.get("ch2"))?.consumedAt).toBeNull()
      const fresh = expectOk(
        await store.settleCredit(op({ creditId: CREDIT_B, nonce: "n4", deposit: deposit("ch2") })),
      )
      expect(fresh.balance).toBe(1995)
    })

    test("I10: a refund freezes too", async () => {
      const { store } = await funded()
      await store.markRefunded("ch1", T0)
      expect(await store.settleCredit(op({ nonce: "n2" }))).toMatchObject({
        reason: "credit_frozen",
      })
    })

    test("I11: expired at lastDeposit + ttl; a new deposit revives the balance", async () => {
      const { store } = await funded()
      const at = T0 + TTL_MS
      expect(await store.settleCredit(op({ nonce: "n2", at }))).toEqual({
        ok: false,
        reason: "credit_expired",
        credit: { balance: 1995, expiresAt: T0 + TTL_MS },
      })
      expectOk(await store.settleCredit(op({ nonce: "n3", at: at - 1 })))
      await store.insert(charge("ch2"))
      const revived = expectOk(
        await store.settleCredit(op({ nonce: "n4", at, deposit: deposit("ch2") })),
      )
      expect(revived.balance).toBe(1990 + 2000 - 5)
      expect(revived.expiresAt).toBe(at + TTL_MS)
    })

    test("reverse: restores the debit once, repeats return the same entry", async () => {
      const { store } = await funded()
      const debit = expectOk(await store.settleCredit(op({ nonce: "n1", price: 100 })))
      expect(debit.balance).toBe(1895)
      const rev = {
        merchantId: "loja1",
        creditId: CREDIT_A,
        nonce: "n1",
        proofTs: T0,
        idemKey: "idem-n1",
        at: T0,
      }
      const first = await store.reverseCredit({ ...rev, entryId: `rev_${hex()}` })
      if (!first.reversed) throw new Error("expected a reversal")
      expect(first).toMatchObject({ replay: false, balance: 1995 })
      expect(first.entry).toMatchObject({ kind: "reversal", amount: 100, ref: "n1" })
      const second = await store.reverseCredit({ ...rev, entryId: `rev_${hex()}` })
      expect(second).toEqual({ ...first, replay: true })
      expect(await sumOf(store)).toBe(1995)
      await expectConsistent(store)
      // The reversed nonce can never debit again.
      expect(await store.settleCredit(op({ nonce: "n1", idemKey: "k-new" }))).toMatchObject({
        reason: "credit_proof_replayed",
      })
    })

    test("reverse without a debit writes a tombstone; a late settle is credit_proof_replayed", async () => {
      const { store } = await funded()
      const rev = {
        merchantId: "loja1",
        creditId: CREDIT_A,
        nonce: "late",
        proofTs: T0,
        idemKey: "idem-late",
        at: T0,
      }
      expect(await store.reverseCredit({ ...rev, entryId: `rev_${hex()}` })).toEqual({
        reversed: false,
      })
      expect(await store.settleCredit(op({ nonce: "late" }))).toMatchObject({
        reason: "credit_proof_replayed",
      })
      expect(await store.listCreditEntries("loja1", CREDIT_A)).toHaveLength(2)
      // Also when the credit does not exist yet.
      expect(
        await store.reverseCredit({ ...rev, creditId: CREDIT_B, entryId: `rev_${hex()}` }),
      ).toEqual({ reversed: false })
      await store.insert(charge("ch2"))
      expect(
        await store.settleCredit(
          op({ creditId: CREDIT_B, nonce: "late", deposit: deposit("ch2") }),
        ),
      ).toEqual({ ok: false, reason: "credit_proof_replayed" })
      expect((await store.get("ch2"))?.consumedAt).toBeNull()
    })

    test("reverse after a refusal leaves the stored refusal in place", async () => {
      const store = make()
      expect((await store.settleCredit(op({ nonce: "n1", idemKey: "k1" }))).ok).toBe(false)
      const rev = {
        merchantId: "loja1",
        creditId: CREDIT_A,
        nonce: "n1",
        proofTs: T0,
        idemKey: "k1",
        at: T0,
      }
      expect(await store.reverseCredit({ ...rev, entryId: `rev_${hex()}` })).toEqual({
        reversed: false,
      })
      expect(await store.settleCredit(op({ nonce: "n1", idemKey: "k1" }))).toEqual({
        ok: false,
        reason: "credit_not_found",
      })
    })

    test("a credit id that does not match its key throws and consumes nothing", async () => {
      const { store } = await funded()
      await store.insert(charge("ch2"))
      await expect(
        store.settleCredit(op({ nonce: "n2", publicKey: "C".repeat(43), deposit: deposit("ch2") })),
      ).rejects.toThrow()
      expect((await store.get("ch2"))?.consumedAt).toBeNull()
      expect(await sumOf(store)).toBe(1995)
    })

    test("a non-positive or unsafe price throws and writes nothing", async () => {
      const { store } = await funded()
      for (const price of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
        await expect(store.settleCredit(op({ nonce: `p${price}`, price }))).rejects.toThrow()
      }
      expect(await sumOf(store)).toBe(1995)
    })

    test("I2: a seeded random sequence keeps balance = Σ entries and balanceAfter = prefix sum", async () => {
      const store = make()
      let seed = 0x2545f491
      const rand = (n: number) => {
        seed = (seed * 1_103_515_245 + 12_345) >>> 0
        return seed % n
      }
      const nonces: string[] = []
      let charges = 0
      let at = T0
      for (let step = 0; step < 300; step++) {
        at += 10
        const roll = rand(10)
        if (roll < 2) {
          const id = `rc${++charges}`
          await store.insert(charge(id, String(100 + rand(500))))
          await store.settleCredit(
            op({ nonce: `d${step}`, at, deposit: deposit(id, 100 + rand(500)), price: 1 }),
          )
        } else if (roll < 7) {
          const nonce = `v${step}`
          nonces.push(nonce)
          await store.settleCredit(op({ nonce, at, price: 1 + rand(120) }))
        } else if (roll < 8 && nonces.length > 0) {
          const nonce = nonces[rand(nonces.length)] ?? "none"
          await store.settleCredit(op({ nonce, at, idemKey: `idem-${nonce}`, price: 7 }))
        } else if (nonces.length > 0) {
          const nonce = nonces[rand(nonces.length)] ?? "none"
          await store.reverseCredit({
            merchantId: "loja1",
            creditId: CREDIT_A,
            nonce,
            proofTs: at,
            idemKey: `idem-${nonce}`,
            at,
            entryId: `rev_${hex()}`,
          })
        }
        await expectConsistent(store)
      }
      expect((await store.listCreditEntries("loja1", CREDIT_A)).length).toBeGreaterThan(50)
    })
  })
}

describe("bunSqliteStore credit schema", () => {
  async function fundedFile() {
    const path = await tempDbPath()
    const store = bunSqliteStore(path)
    await store.insert(charge("ch1"))
    expectOk(await store.settleCredit(op({ nonce: "n1", deposit: deposit("ch1") })))
    const db = new Database(path)
    db.run("PRAGMA busy_timeout = 5000")
    return { path, store, db }
  }

  test("I2: credit_entries is append-only", async () => {
    const { db } = await fundedFile()
    expect(() => db.run("UPDATE credit_entries SET amount = 1")).toThrow(/append-only/)
    expect(() => db.run("DELETE FROM credit_entries")).toThrow(/append-only/)
    db.close()
  })

  test("I1: a raw insert with balance_after < 0 throws", async () => {
    const { db } = await fundedFile()
    expect(() =>
      db.run(
        `INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
         VALUES ('dbt_x', '${CREDIT_A}', 'debit', -5000, 'nx', -3005, 0)`,
      ),
    ).toThrow(/CHECK/)
    db.close()
  })

  test("I3: a second deposit entry for one charge violates the unique index", async () => {
    const { db } = await fundedFile()
    expect(() =>
      db.run(
        `INSERT INTO credit_entries (id, credit_id, kind, amount, ref, balance_after, at)
         VALUES ('dep_x', '${CREDIT_A}', 'deposit', 2000, 'ch1', 3995, 0)`,
      ),
    ).toThrow(/UNIQUE/)
    db.close()
  })

  test("I9: pruning removes old nonce rows (count query)", async () => {
    const { store, db } = await fundedFile()
    const count = () =>
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM credit_nonces").get()?.n
    await store.settleCredit(op({ nonce: "n2" }))
    expect(count()).toBe(2)
    const later = T0 + RETENTION_MS + 1
    await store.settleCredit(op({ nonce: "n3", at: later, proofTs: later }))
    expect(count()).toBe(1)
    // The ledger rows are never pruned.
    expect(await store.listCreditEntries("loja1", CREDIT_A)).toHaveLength(4)
    db.close()
  })

  test("reopening an existing file keeps the ledger", async () => {
    const { path, db } = await fundedFile()
    db.close()
    const reopened = bunSqliteStore(path)
    expect((await reopened.getCredit("loja1", CREDIT_A))?.balance).toBe(1995)
    expect(await reopened.settleCredit(op({ nonce: "n1", idemKey: "other" }))).toMatchObject({
      reason: "credit_proof_replayed",
    })
  })

  test("a file created before credit gains the tables and keeps its charges", async () => {
    const path = await tempDbPath()
    const old = new Database(path)
    old.run(`CREATE TABLE charges (
      id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, pay_to TEXT NOT NULL, amount TEXT NOT NULL,
      resource_url TEXT NOT NULL, description TEXT, provider TEXT NOT NULL, br_code TEXT NOT NULL,
      br_code_base64 TEXT, expires_at TEXT NOT NULL, created_at INTEGER NOT NULL, paid_at INTEGER,
      disputed_at INTEGER, refunded_at INTEGER, consumed_at INTEGER, consumed_key TEXT)`)
    old.close()
    const store = bunSqliteStore(path)
    await store.insert(charge("ch1"))
    expect(
      expectOk(await store.settleCredit(op({ nonce: "n1", deposit: deposit("ch1") }))).balance,
    ).toBe(1995)
  })
})
