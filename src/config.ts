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

export function loadServerConfig() {
  const required = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set. See .env.example.`);
    return value;
  };
  // Render sets RENDER_EXTERNAL_URL itself.
  const publicUrl = (process.env.PUBLIC_BASE_URL || required("RENDER_EXTERNAL_URL")).replace(/\/+$/, "");
  if (!publicUrl.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must start with https://");
  return {
    ...loadConfig(),
    port: positive("PORT", 3000),
    twilio: {
      accountSid: required("TWILIO_ACCOUNT_SID"),
      authToken: required("TWILIO_AUTH_TOKEN"),
      publicUrl,
      /** Our Twilio number. Without it, reminder calls stay switched off. */
      phoneNumber: process.env.TWILIO_PHONE_NUMBER
        ? (normalisePhone(process.env.TWILIO_PHONE_NUMBER) ?? undefined)
        : undefined,
    },
    sessionSecret: process.env.SESSION_SECRET || undefined,
    voice: {
      language: process.env.VOICE_LANGUAGE || "en-US",
      voice: process.env.VOICE_ID || undefined,
      silenceMs: positive("SILENCE_SECONDS", 8) * 1000,
      maxSeconds: positive("MAX_INBOUND_CALL_SECONDS", 600),
    },
    demo: { enrol: process.env.DEMO_ENROL === "true", maxTraders: positive("DEMO_MAX_TRADERS", 50) },
  };
}

export type ServerConfig = ReturnType<typeof loadServerConfig>;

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
    globalPerDay: positive("REMINDERS_GLOBAL_PER_DAY", 50),
  };
  return { databaseUrl, model: process.env.LLM_MODEL || "claude-haiku-5-5", limits };
}
