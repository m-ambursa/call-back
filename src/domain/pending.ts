/**
 * Nothing is saved and no call is placed without a pending action that the caller
 * then confirms. The model can only create pending actions; only code commits them.
 */
import type { Db, Tx } from "../db/client.js";
import { checkReminder, type ReminderLimits, type Refusal } from "../reminders/policy.js";
import { type CustomerRef, ensureCustomer, postDebt, postPayment, postSale } from "./ledger.js";
import { type LocalDate, toUtc } from "./dates.js";

export const PENDING_TTL_MS = 5 * 60_000;

/** Kobo travels as a string because JSON has no bigint. */
export type Action =
  | { kind: "SALE"; item: string; quantity: number; amountKobo: string }
  | {
      kind: "DEBT";
      customer: CustomerRef;
      customerName: string;
      phone?: string | undefined;
      item: string;
      quantity?: number | undefined;
      amountKobo: string;
      dueDate: LocalDate;
    }
  | { kind: "PAYMENT"; customerId: string; customerName: string; amountKobo: string }
  | { kind: "REMINDER_CALL"; customerId: string; customerName: string; phone: string }
  /** What a debtor said they would pay. It is a note on the call, never a ledger entry. */
  | { kind: "PROMISE"; reminderCallId: string; amountKobo: string; date: LocalDate };

export interface Owner {
  traderId: string;
  sessionId: string;
}

export async function createPending(db: Db, owner: Owner, action: Action, now: Date): Promise<string> {
  await resolveAll(db, owner, "SUPERSEDED", now);
  const row = await db.pendingAction.create({
    data: {
      ...owner,
      kind: action.kind,
      payload: action as object,
      expiresAt: new Date(now.getTime() + PENDING_TTL_MS),
    },
  });
  return row.id;
}

/** Drops whatever this session has waiting, for example when the call is cut. */
export async function resolveAll(
  db: Db,
  owner: Owner,
  status: "CANCELLED" | "SUPERSEDED" | "EXPIRED",
  now: Date,
): Promise<void> {
  await db.pendingAction.updateMany({
    where: { ...owner, status: "PENDING" },
    data: { status, resolvedAt: now },
  });
}

export type CommitResult =
  | { ok: true; action: Action; reminderCallId?: string; phone?: string }
  | { ok: false; reason: "gone" | Refusal };

export async function commitPending(
  db: Db,
  owner: Owner,
  id: string,
  now: Date,
  limits: ReminderLimits,
): Promise<CommitResult> {
  return db.$transaction(async (tx): Promise<CommitResult> => {
    // Claiming the row first means a repeated "yes" cannot save twice.
    const claimed = await tx.pendingAction.updateMany({
      where: { id, ...owner, status: "PENDING", expiresAt: { gt: now } },
      data: { status: "COMMITTED", resolvedAt: now },
    });
    if (claimed.count !== 1) return { ok: false, reason: "gone" };

    const row = await tx.pendingAction.findUniqueOrThrow({ where: { id } });
    return apply(tx, owner.traderId, row.payload as unknown as Action, id, now, limits);
  });
}

async function apply(
  tx: Tx,
  traderId: string,
  action: Action,
  pendingActionId: string,
  now: Date,
  limits: ReminderLimits,
): Promise<CommitResult> {
  switch (action.kind) {
    case "SALE":
      await postSale(tx, traderId, {
        item: action.item,
        quantity: action.quantity,
        amountKobo: BigInt(action.amountKobo),
        pendingActionId,
      });
      return { ok: true, action };
    case "DEBT": {
      const customer = await ensureCustomer(tx, traderId, action.customer, action.phone);
      await postDebt(tx, traderId, customer.id, {
        item: action.item,
        quantity: action.quantity,
        amountKobo: BigInt(action.amountKobo),
        dueDate: action.dueDate,
        pendingActionId,
      });
      return { ok: true, action };
    }
    case "PAYMENT":
      await postPayment(tx, traderId, action.customerId, BigInt(action.amountKobo), pendingActionId);
      return { ok: true, action };
    case "PROMISE": {
      const saved = await tx.reminderCall.updateMany({
        where: { id: action.reminderCallId, traderId, status: { not: "ENDED" } },
        data: {
          status: "ENDED",
          outcome: "PROMISED",
          promisedKobo: BigInt(action.amountKobo),
          promisedDate: toUtc(action.date),
          endedAt: now,
        },
      });
      return saved.count === 1 ? { ok: true, action } : { ok: false, reason: "gone" };
    }
    case "REMINDER_CALL": {
      const trader = await tx.trader.findUniqueOrThrow({ where: { id: traderId } });
      const refusal = await checkReminder(tx, limits, trader, action.phone, now);
      if (refusal) return { ok: false, reason: refusal };
      const customer = await ensureCustomer(tx, traderId, { id: action.customerId }, action.phone);
      const call = await tx.reminderCall.create({
        data: { traderId, customerId: customer.id, phone: action.phone, createdAt: now },
      });
      return { ok: true, action, reminderCallId: call.id, phone: action.phone };
    }
  }
}
