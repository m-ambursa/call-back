/** Whether a reminder call is allowed right now. Checked before asking and again at commit. */
import type { Db, Tx } from "../db/client.js";
import { lagosClock } from "../domain/dates.js";

export interface ReminderLimits {
  allowedNumbers: string[];
  perDebtorPerDay: number;
  perTraderPerHour: number;
  perTraderPerDay: number;
  maxCallSeconds: number;
  /** Across all traders, to cap the bill. */
  globalPerDay: number;
}

export type Refusal =
  | "outside_hours"
  | "not_allowed"
  | "opted_out"
  | "debtor_limit"
  | "trader_limit";

export const REFUSALS: Record<Refusal, string> = {
  outside_hours: "I can only call between 9am and 6pm. Please ask me again then.",
  not_allowed: "In this demo I can't call that number.",
  opted_out: "That person asked not to be called again, so I won't call them.",
  debtor_limit: "I've already called them enough today. Please try tomorrow.",
  trader_limit: "You've reached the limit for reminder calls for now.",
};

export async function checkReminder(
  db: Db | Tx,
  limits: ReminderLimits,
  trader: { id: string; phone: string; demo: boolean },
  phone: string,
  now: Date,
): Promise<Refusal | null> {
  const { hour } = lagosClock(now);
  if (hour < 9 || hour >= 18) return "outside_hours";
  const listed = !trader.demo && limits.allowedNumbers.includes(phone);
  if (phone !== trader.phone && !listed) return "not_allowed";
  if (await db.optOut.findUnique({ where: { phone } })) return "opted_out";

  const hourAgo = new Date(now.getTime() - 3_600_000);
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const [toDebtor, inHour, inDay, everyone] = await Promise.all([
    db.reminderCall.count({ where: { phone, createdAt: { gt: dayAgo } } }),
    db.reminderCall.count({ where: { traderId: trader.id, createdAt: { gt: hourAgo } } }),
    db.reminderCall.count({ where: { traderId: trader.id, createdAt: { gt: dayAgo } } }),
    db.reminderCall.count({ where: { createdAt: { gt: dayAgo } } }),
  ]);
  if (toDebtor >= limits.perDebtorPerDay) return "debtor_limit";
  if (inHour >= limits.perTraderPerHour || inDay >= limits.perTraderPerDay || everyone >= limits.globalPerDay) {
    return "trader_limit";
  }
  return null;
}
