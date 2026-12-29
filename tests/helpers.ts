import { randomInt, randomUUID } from "node:crypto";
import { createDb } from "../src/db/client.js";
import type { Completion, LlmProvider, Message } from "../src/llm/provider.js";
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
  globalPerDay: 1_000_000,
});

/** A Tuesday morning in Lagos; calls are allowed. */
export const NOW = new Date("2026-12-29T10:00:00+01:00");

/** A model that returns exactly what the test says it returns. */
export function scriptedLlm(...steps: (Completion | Error)[]) {
  const requests: { system: string; tools: string[]; messages: Message[] }[] = [];
  let n = 0;
  const llm: LlmProvider = {
    async complete({ system, tools, messages }) {
      requests.push({ system, tools: tools.map((t) => t.name), messages: structuredClone(messages) });
      const step = steps.shift();
      if (!step) throw new Error("unexpected model request");
      if (step instanceof Error) throw step;
      return step;
    },
  };
  const tool = (name: string, input: Record<string, unknown>): Completion => ({
    text: "",
    toolCalls: [{ id: `t${++n}`, name, input }],
  });
  return { llm, requests, steps, tool };
}
