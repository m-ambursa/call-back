import { describe, expect, it } from "vitest";
import * as ledger from "../src/domain/ledger.js";
import { commitPending, createPending, resolveAll, type Action } from "../src/domain/pending.js";
import { db, limitsFor, newSession, newTrader, NOW } from "./helpers.js";

const limits = limitsFor();

const debt = (name: string, naira: number, dueDate = "2027-01-01"): Action => ({
  kind: "DEBT",
  customer: { newName: name },
  customerName: name,
  item: "rice",
  quantity: 2,
  amountKobo: String(naira * 100),
  dueDate,
});

async function save(traderId: string, action: Action) {
  const owner = { traderId, sessionId: newSession() };
  const id = await createPending(db, owner, action, NOW);
  const result = await commitPending(db, owner, id, NOW, limits);
  expect(result.ok).toBe(true);
  return { owner, id };
}

describe("pending actions", () => {
  it("saves nothing until committed, and commits only once", async () => {
    const trader = await newTrader();
    const owner = { traderId: trader.id, sessionId: newSession() };
    const id = await createPending(db, owner, debt("Musa", 160_000), NOW);
    expect(await ledger.listDebtors(db, trader.id)).toEqual([]);
    expect(await ledger.listCustomers(db, trader.id)).toEqual([]);

    const results = await Promise.all([
      commitPending(db, owner, id, NOW, limits),
      commitPending(db, owner, id, NOW, limits),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const [musa] = await ledger.listDebtors(db, trader.id);
    expect(musa).toMatchObject({ name: "Musa", owedKobo: 16_000_000n, dueDate: "2027-01-01" });
  });

  it("will not commit after cancel, correction, drop or expiry", async () => {
    const trader = await newTrader();
    const owner = { traderId: trader.id, sessionId: newSession() };

    const cancelled = await createPending(db, owner, debt("A", 100), NOW);
    await resolveAll(db, owner, "CANCELLED", NOW);
    const superseded = await createPending(db, owner, debt("B", 100), NOW);
    const current = await createPending(db, owner, debt("B", 150), NOW);
    const late = new Date(NOW.getTime() + 6 * 60_000);

    for (const [id, when] of [[cancelled, NOW], [superseded, NOW], [current, late]] as const) {
      expect(await commitPending(db, owner, id, when, limits)).toEqual({ ok: false, reason: "gone" });
    }
    expect(await ledger.listDebtors(db, trader.id)).toEqual([]);
  });

  it("will not let another trader or session commit", async () => {
    const [mine, theirs] = [await newTrader(), await newTrader()];
    const owner = { traderId: mine.id, sessionId: newSession() };
    const id = await createPending(db, owner, debt("Musa", 100), NOW);
    for (const other of [
      { traderId: theirs.id, sessionId: owner.sessionId },
      { traderId: mine.id, sessionId: newSession() },
    ]) {
      expect((await commitPending(db, other, id, NOW, limits)).ok).toBe(false);
    }
  });
});

describe("ledger", () => {
  it("refuses updates and deletes in the database itself", async () => {
    const trader = await newTrader();
    await save(trader.id, debt("Musa", 100));
    const where = { traderId: trader.id };
    await expect(db.ledgerEntry.updateMany({ where, data: { amountKobo: 1n } })).rejects.toThrow(/append-only/);
    await expect(db.ledgerEntry.deleteMany({ where })).rejects.toThrow(/append-only/);
  });

  it("fixes mistakes with a reversing entry", async () => {
    const trader = await newTrader();
    await save(trader.id, debt("Musa", 100));
    const entry = await db.ledgerEntry.findFirstOrThrow({ where: { traderId: trader.id } });

    await ledger.reverseEntry(db, trader.id, entry.id);
    expect(await ledger.listDebtors(db, trader.id)).toEqual([]);
    expect(await db.ledgerEntry.count({ where: { traderId: trader.id } })).toBe(2);
    await expect(ledger.reverseEntry(db, trader.id, entry.id)).rejects.toThrow(/already/);
  });

  it("reduces a debt only by payments, clearing the earliest due first", async () => {
    const trader = await newTrader();
    await save(trader.id, debt("Musa", 100, "2027-01-01"));
    const [musa] = await ledger.listDebtors(db, trader.id);
    await save(trader.id, { ...debt("Musa", 50, "2027-02-01"), customer: { id: musa!.customerId } } as Action);

    const pay = (naira: number): Action => ({
      kind: "PAYMENT",
      customerId: musa!.customerId,
      customerName: "Musa",
      amountKobo: String(naira * 100),
    });
    await save(trader.id, pay(120));
    const [after] = await ledger.listDebtors(db, trader.id);
    expect(after).toMatchObject({ owedKobo: 3000n, dueDate: "2027-02-01" });

    await expect(save(trader.id, pay(31))).rejects.toThrow(/more than/);
    expect((await ledger.listDebtors(db, trader.id))[0]!.owedKobo).toBe(3000n);
  });

  it("keeps each trader's records apart", async () => {
    const [mine, theirs] = [await newTrader(), await newTrader()];
    await save(mine.id, debt("Musa", 100));
    const [musa] = await ledger.listDebtors(db, mine.id);
    const entry = await db.ledgerEntry.findFirstOrThrow({ where: { traderId: mine.id } });

    expect(await ledger.listDebtors(db, theirs.id)).toEqual([]);
    await expect(ledger.reverseEntry(db, theirs.id, entry.id)).rejects.toThrow(/no such entry/);
    await expect(
      db.$transaction((tx) => ledger.ensureCustomer(tx, theirs.id, { id: musa!.customerId })),
    ).rejects.toThrow(/no such customer/);
    // Even a direct insert cannot attach an entry to another trader's customer.
    await expect(
      db.ledgerEntry.create({
        data: { traderId: theirs.id, customerId: musa!.customerId, type: "DEBT", item: "x", amountKobo: 1n },
      }),
    ).rejects.toThrow();
  });
});
