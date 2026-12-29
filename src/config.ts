import type { ReminderLimits } from "./reminders/policy.js";
import { normalisePhone } from "./domain/phone.js";

try {
  process.loadEnvFile();
} catch {
  // No .env file: rely on the real environment.
}

// An empty value in .env must not hide an `ant auth login` profile.
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;

function positive(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`);
  return value;
}

export function loadConfig() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set. Copy .env.example to .env.");
  const limits: ReminderLimits = {
    allowedNumbers: (process.env.ALLOWED_CALL_NUMBERS ?? "")
      .split(",")
      .map((n) => normalisePhone(n.trim()))
      .filter((n): n is string => n !== null),
    perDebtorPerDay: positive("REMINDERS_PER_DEBTOR_PER_DAY", 2),
    perTraderPerHour: positive("REMINDERS_PER_TRADER_PER_HOUR", 5),
    perTraderPerDay: positive("REMINDERS_PER_TRADER_PER_DAY", 20),
    maxCallSeconds: positive("MAX_CALL_SECONDS", 180),
  };
  return { databaseUrl, model: process.env.LLM_MODEL || "claude-haiku-5-5", limits };
}
