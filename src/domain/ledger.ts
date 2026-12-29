/**
 * The ledger. Entries are only ever added. Every query is scoped by traderId, and
 * every total is computed here.
 */
import type { Db, Tx } from "../db/client.js";
import { type LocalDate, fromUtc, toUtc } from "./dates.js";
import { formatNaira, sumKobo } from "./money.js";
import { nameKey } from "./names.js";

export class LedgerError extends Error {}

export type CustomerRef =
  | { id: string }
  | { newName: string; label?: string | undefined };

export interface Debtor {
  customerId: string;
  name: string;
  label: string;
  phone: string | null;
  owedKobo: bigint;
  /** Due date of the oldest debt not yet paid off. */
  dueDate: LocalDate | null;
  promise: { amountKobo: bigint; date: LocalDate } | null;
}

export function listCustomers(db: Db | Tx, traderId: string) {
  return db.customer.findMany({ where: { traderId }, orderBy: { createdAt: "asc" } });
}

/** Finds the trader's own customer, or creates the new one being confirmed. */
export async function ensureCustomer(tx: Tx, traderId: string, ref: CustomerRef, phone?: string) {
  if ("id" in ref) {
    const found = await tx.customer.findFirst({ where: { id: ref.id, traderId } });
    if (!found) throw new LedgerError("no such customer");
    if (phone && phone !== found.phone) {
      return tx.customer.update({ where: { id: found.id }, data: { phone } });
    }
    return found;
  }
  const data = { traderId, nameKey: nameKey(ref.newName), label: ref.label ?? "" };
  if (!data.nameKey) throw new LedgerError("customer needs a name");
  return tx.customer.upsert({
    where: { traderId_nameKey_label: data },
    create: { ...data, name: ref.newName.trim(), phone: phone ?? null },
    update: phone ? { phone } : {},
  });
}

/** Locks the customer row so two sessions cannot both pay off the same balance. */
async function lockCustomer(tx: Tx, traderId: string, customerId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE id = ${customerId} AND "traderId" = ${traderId} FOR UPDATE`;
}

export async function balanceOf(db: Db | Tx, traderId: string, customerId: string): Promise<bigint> {
  const rows = await db.ledgerEntry.findMany({
    where: { traderId, customerId },
    select: { amountKobo: true },
  });
  return sumKobo(rows.map((r) => r.amountKobo));
}

interface NewEntry {
  item: string;
  amountKobo: bigint;
  quantity?: number | undefined;
  pendingActionId?: string | undefined;
}

function assertPositive(amountKobo: bigint): void {
  if (amountKobo <= 0n) throw new LedgerError("amount must be positive");
}

export async function postSale(tx: Tx, traderId: string, entry: NewEntry) {
  assertPositive(entry.amountKobo);
  return tx.ledgerEntry.create({ data: { ...entry, traderId, type: "SALE" } });
}

export async function postDebt(
  tx: Tx,
  traderId: string,
  customerId: string,
  entry: NewEntry & { dueDate: LocalDate },
) {
  assertPositive(entry.amountKobo);
  const { dueDate, ...rest } = entry;
  return tx.ledgerEntry.create({
    data: { ...rest, traderId, customerId, type: "DEBT", dueDate: toUtc(dueDate) },
  });
}

/** `amountKobo` is the positive amount received; it is stored negative. */
export async function postPayment(
  tx: Tx,
  traderId: string,
  customerId: string,
  amountKobo: bigint,
  pendingActionId?: string,
) {
  assertPositive(amountKobo);
  await lockCustomer(tx, traderId, customerId);
  const owed = await balanceOf(tx, traderId, customerId);
  if (amountKobo > owed) throw new LedgerError(`payment is more than the ${formatNaira(owed)} owed`);
  return tx.ledgerEntry.create({
    data: {
      traderId,
      customerId,
      type: "PAYMENT",
      item: "payment",
      amountKobo: -amountKobo,
      ...(pendingActionId ? { pendingActionId } : {}),
    },
  });
}

/** Corrects a mistake by adding the opposite entry. The original is never touched. */
export async function reverseEntry(db: Db, traderId: string, entryId: string) {
  return db.$transaction(async (tx) => {
    const original = await tx.ledgerEntry.findFirst({
      where: { id: entryId, traderId },
      include: { reversal: true },
    });
    if (!original) throw new LedgerError("no such entry");
    if (original.type === "REVERSAL") throw new LedgerError("a reversal cannot be reversed");
    if (original.reversal) throw new LedgerError("entry is already reversed");
    if (original.customerId) {
      await lockCustomer(tx, traderId, original.customerId);
      const owed = await balanceOf(tx, traderId, original.customerId);
      if (owed - original.amountKobo < 0n) {
        throw new LedgerError("reverse the payments against this debt first");
      }
    }
    return tx.ledgerEntry.create({
      data: {
        traderId,
        customerId: original.customerId,
        type: "REVERSAL",
        item: original.item,
        quantity: original.quantity,
        amountKobo: -original.amountKobo,
        reversesId: original.id,
      },
    });
  });
}

/** Who owes what. Payments clear the debts that fell due first. */
export async function listDebtors(db: Db | Tx, traderId: string): Promise<Debtor[]> {
  const customers = await db.customer.findMany({
    where: { traderId },
    include: {
      entries: { include: { reversal: true }, orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }] },
      calls: { where: { outcome: "PROMISED" }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });

  return customers
    .map((c): Debtor => {
      const owedKobo = sumKobo(c.entries.map((e) => e.amountKobo));
      let paid = -sumKobo(
        c.entries.filter((e) => e.type === "PAYMENT" && !e.reversal).map((e) => e.amountKobo),
      );
      let dueDate: LocalDate | null = null;
      for (const debt of c.entries.filter((e) => e.type === "DEBT" && !e.reversal)) {
        if (paid >= debt.amountKobo) {
          paid -= debt.amountKobo;
          continue;
        }
        dueDate = debt.dueDate ? fromUtc(debt.dueDate) : null;
        break;
      }
      const call = c.calls[0];
      return {
        customerId: c.id,
        name: c.name,
        label: c.label,
        phone: c.phone,
        owedKobo,
        dueDate,
        promise:
          call?.promisedKobo && call.promisedDate
            ? { amountKobo: call.promisedKobo, date: fromUtc(call.promisedDate) }
            : null,
      };
    })
    .filter((d) => d.owedKobo > 0n)
    .sort((a, b) => (a.owedKobo < b.owedKobo ? 1 : a.owedKobo > b.owedKobo ? -1 : 0));
}
