/**
 * A phone call in the terminal. Each line you type is what the caller said.
 *
 *   npm run simulate -- [--fresh] [--from +234...] [--now 2026-12-29T10:00] [--offline] [--script file]
 *
 * An empty line is silence. /hangup drops the call. /noanswer (on a reminder) is no answer.
 */
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { type Deps, TraderSession } from "../agent/session.js";
import type { Turn } from "../agent/speech.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { maskPhone } from "../domain/phone.js";
import { anthropicProvider } from "../llm/anthropic.js";
import { offlineProvider } from "../llm/offline.js";
import { log } from "../logger.js";
import { ReminderSession } from "../reminders/session.js";

const { values } = parseArgs({
  options: {
    from: { type: "string", default: "+2348000000001" },
    fresh: { type: "boolean", default: false },
    now: { type: "string" },
    offline: { type: "boolean", default: false },
    script: { type: "string" },
  },
});

const config = loadConfig();
const db = createDb(config.databaseUrl);

// --now is Lagos time unless it says otherwise; the clock then runs normally from there.
const start = values.now
  ? new Date(/(Z|[+-]\d\d:\d\d)$/.test(values.now) ? values.now : `${values.now}+01:00`)
  : new Date();
if (Number.isNaN(start.getTime())) throw new Error("--now must look like 2026-12-29T10:00");
const offset = start.getTime() - Date.now();

const deps: Deps = {
  db,
  llm: values.offline ? offlineProvider : anthropicProvider({ model: config.model }),
  limits: config.limits,
  clock: () => new Date(Date.now() + offset),
  log,
};

let from = values.from;
if (values.fresh) {
  from = `+234700${String(randomInt(10_000_000)).padStart(7, "0")}`;
  await db.trader.create({ data: { name: "Demo Stores", phone: from } });
}

console.log(values.offline ? "Model: offline keyword stand-in" : `Model: ${config.model}`);
const started = await TraderSession.start(deps, from);
if (!started) {
  console.error(`No trader has the number ${maskPhone(from)}. Run "npm run db:seed" or use --fresh.`);
  await db.$disconnect();
  process.exit(1);
}

const trader = started.session;
let reminder = null as ReminderSession | null;

const lines = values.script
  ? readFileSync(values.script, "utf8").trimEnd().split(/\r?\n/)
  : createInterface({ input: process.stdin });
const echo = values.script !== undefined || !process.stdin.isTTY;

const prompt = () => {
  if (!echo) process.stdout.write(reminder ? "debtor> " : "trader> ");
};
const agent = (turn: Turn) => console.log(`CallBook: ${turn.say}`);

/** Returns false when the trader's call is over. */
async function handle(turn: Turn): Promise<boolean> {
  agent(turn);
  if (turn.dial) {
    console.log(`\n--- reminder call to ${maskPhone(turn.dial.phone)} (you are now the debtor) ---`);
    const call = await ReminderSession.start(deps, turn.dial.reminderCallId);
    agent(call.turn);
    reminder = call.turn.end ? null : call.session;
    return true;
  }
  if (turn.end && reminder) {
    console.log("--- reminder call ended (you are the trader again) ---\n");
    reminder = null;
    return true;
  }
  return !turn.end;
}

agent(started.turn);
prompt();

for await (const line of lines) {
  if (line.startsWith("#")) continue;
  if (echo) console.log(`${reminder ? "debtor> " : "trader> "}${line}`);

  if (line === "/hangup") {
    if (!reminder) break;
    await reminder.hangUp();
    await handle({ say: "(the debtor hung up)", end: true });
  } else if (line === "/noanswer" && reminder) {
    await reminder.noAnswer();
    await handle({ say: "(no answer)", end: true });
  } else {
    const session = reminder ?? trader;
    const turn = line.trim() ? await session.hear(line) : await session.silence();
    if (!(await handle(turn))) break;
  }
  prompt();
}

await reminder?.hangUp();
await trader.hangUp();
console.log("(call ended)");
await db.$disconnect();
process.exit(0);
