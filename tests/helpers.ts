import { randomInt, randomUUID } from "node:crypto";
import { createDb } from "../src/db/client.js";
import type { ReminderLimits } from "../src/reminders/policy.js";

try {
  process.loadEnvFile();
} catch {
  // CI provides the variables directly.
}

export const db = createDb(
  process.env.TEST_DATABASE_URL ?? "postgresql://callbook:callbook@127.0.0.1:5440/callbook_test",
);

/** Random numbers keep tests independent: the append-only ledger is never cleared. */
export const randomPhone = () => `+234700${String(randomInt(10_000_000)).padStart(7, "0")}`;

export async function newTrader(name = "Test Stores") {
  return db.trader.create({ data: { name, phone: randomPhone() } });
}

export const newSession = () => randomUUID();

export const limitsFor = (...allowedNumbers: string[]): ReminderLimits => ({
  allowedNumbers,
  perDebtorPerDay: 2,
  perTraderPerHour: 5,
  perTraderPerDay: 20,
  maxCallSeconds: 180,
});

/** A Tuesday morning in Lagos; calls are allowed. */
export const NOW = new Date("2026-12-29T10:00:00+01:00");
