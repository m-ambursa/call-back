/** One phone conversation with a trader. */
import { randomUUID } from "node:crypto";
import type { Db } from "../db/client.js";
import { classifyReply } from "../domain/confirm.js";
import { lagosClock, speakDate } from "../domain/dates.js";
import { commitPending, createPending, resolveAll, type CommitResult } from "../domain/pending.js";
import { maskPhone } from "../domain/phone.js";
import type { LlmProvider, Message, ToolResult } from "../llm/provider.js";
import { REFUSALS, type ReminderLimits } from "../reminders/policy.js";
import { spokenDigits, verifyPin } from "./pin.js";
import { issueWebCode } from "../web/auth.js";
import { toSpeech, type Turn } from "./speech.js";
import { runTool, TOOLS, type Outcome } from "./tools.js";

export interface Deps {
  db: Db;
  llm: LlmProvider;
  limits: ReminderLimits;
  clock: () => Date;
  log?: (message: string) => void;
  /** False where calls to debtors cannot be placed yet. */
  remindersEnabled?: boolean;
}

const HELP = "Tell me a sale, a debt or a payment, or ask who owes you.";
const SORRY = "Sorry, something went wrong and nothing was saved. Please say that again.";
const PIN_TRIES = 3;
const PIN_LOCK_MS = 15 * 60_000;

interface Waiting {
  id: string;
  readback: string;
  mustHear: string[];
  /** False if the caller spoke over the read-back before hearing the key facts. */
  heard: boolean;
}

interface Trader {
  id: string;
  name: string;
  phone: string;
  pinHash: string | null;
  demo: boolean;
}

export class TraderSession {
  private readonly id = randomUUID();
  private history: Message[] = [];
  private waiting: Waiting | null = null;
  private silences = 0;
  private needsPin: boolean;
  private readonly system: string;

  private constructor(private readonly deps: Deps, private readonly trader: Trader) {
    this.needsPin = trader.pinHash !== null;
    this.system = [
      `You are CallBook, a bookkeeper a Nigerian trader talks to on the phone. This trader is ${trader.name}.`,
      `Today is ${speakDate(lagosClock(deps.clock()).date)} in Lagos.`,
      "Their words come from speech recognition and may be wrong or incomplete.",
      "Use a tool for every sale, debt, payment, question about debts, or reminder call. Use one tool at a time.",
      "The tools only prepare an action. The system reads it back, gets a yes and saves it, so never say that something is saved or that a call was made.",
      "If the trader corrects a read-back, call the tool again with every field, corrected.",
      "Never guess an amount, name or date. If one is missing or unclear, ask one short question.",
      "Never add, subtract or total money yourself.",
      "You can only see this trader's records.",
      "Your reply is spoken aloud: one or two short sentences of plain English, with no markdown or lists.",
    ].join("\n");
  }

  /** The caller's number decides whose records this conversation can touch. */
  static async start(deps: Deps, callerPhone: string): Promise<{ session: TraderSession; turn: Turn } | null> {
    const trader = await deps.db.trader.findUnique({ where: { phone: callerPhone } });
    if (!trader) return null;
    deps.log?.(`call from ${maskPhone(callerPhone)}`);
    const session = new TraderSession(deps, trader);
    const say = session.needsPin
      ? "Welcome to CallBook. Please enter or say your PIN."
      : `Hello ${trader.name}, this is CallBook. ${HELP}`;
    return { session, turn: { say } };
  }

  async hear(text: string): Promise<Turn> {
    this.silences = 0;
    if (this.needsPin) return this.checkPin(text);
    if (!text.trim() && !this.waiting) return { say: "Sorry, I didn't catch that. Please say it again." };

    // Keypad only. The code is kept out of the model's history.
    if (text.trim() === "*") {
      const code = await issueWebCode(this.deps.db, this.trader.id, this.deps.clock());
      const spoken = code.split("").join(" ");
      return { say: `Your web code is ${spoken}, once more, ${spoken}. It works once, for ten minutes.` };
    }

    let note = "";
    if (this.waiting) {
      const reply = classifyReply(text);
      if (reply === "yes") return this.confirm(text);
      if (reply === "no") {
        await this.drop();
        return this.reply(text, "Okay, I haven't saved anything. What should I change?");
      }
      if (reply === "repeat") return this.readAgain("");
      if (reply === "filler") return this.readAgain("Sorry, I didn't catch that. ");
      // Anything else cancels, so a later "yes" can never save the old version.
      await this.drop();
      note = "(That read-back was not confirmed, so nothing was saved.) ";
    }
    return this.think(note + text);
  }

  /** The caller spoke over us. `heard` is what had been spoken up to then. */
  interrupted(heard: string): void {
    if (this.waiting && !this.waiting.mustHear.every((fact) => heard.includes(fact))) {
      this.waiting.heard = false;
    }
  }

  async silence(): Promise<Turn> {
    this.silences += 1;
    if (this.silences >= 2) {
      await this.hangUp();
      return { say: "I'll let you go. Anything not confirmed was not saved. Goodbye.", end: true };
    }
    if (this.needsPin) return { say: "Please enter or say your PIN." };
    if (this.waiting) return this.readAgain("Are you still there? ");
    return { say: `Are you still there? ${HELP}` };
  }

  /** The call ended or dropped: nothing unconfirmed survives. */
  async hangUp(): Promise<void> {
    await this.drop();
  }

  private get owner() {
    return { traderId: this.trader.id, sessionId: this.id };
  }

  private async drop(): Promise<void> {
    this.waiting = null;
    await resolveAll(this.deps.db, this.owner, "CANCELLED", this.deps.clock());
  }

  private readAgain(prefix: string): Turn {
    this.waiting!.heard = true;
    return { say: prefix + this.waiting!.readback };
  }

  /** Records a turn that code handled, so the model knows what happened. */
  private reply(heard: string, say: string, extra: Partial<Turn> = {}): Turn {
    this.history.push({ role: "user", text: heard }, { role: "assistant", text: say });
    return { say, ...extra };
  }

  private async confirm(text: string): Promise<Turn> {
    const waiting = this.waiting!;
    if (!waiting.heard) return this.readAgain("Let me finish first. ");
    this.waiting = null;
    let result: CommitResult;
    try {
      result = await commitPending(this.deps.db, this.owner, waiting.id, this.deps.clock(), this.deps.limits);
    } catch (error) {
      this.deps.log?.(`commit failed: ${(error as Error).message}`);
      return this.reply(text, SORRY);
    }
    if (!result.ok) {
      const why = result.reason === "gone" ? "That took too long, so nothing was saved. Please tell me again." : REFUSALS[result.reason];
      return this.reply(text, why);
    }
    const action = result.action;
    if (action.kind === "REMINDER_CALL") {
      return this.reply(text, `Okay, I'm calling ${action.customerName} now.`, {
        dial: { reminderCallId: result.reminderCallId!, phone: result.phone! },
      });
    }
    return this.reply(text, "Saved. Anything else?");
  }

  private async checkPin(text: string): Promise<Turn> {
    const { db, clock } = this.deps;
    const now = clock();
    const row = await db.trader.findUniqueOrThrow({ where: { id: this.trader.id } });
    if (row.pinLockedUntil && row.pinLockedUntil > now) {
      return { say: "Too many wrong PINs. Please call again later. Goodbye.", end: true };
    }
    if (verifyPin(spokenDigits(text), row.pinHash!)) {
      this.needsPin = false;
      await db.trader.update({ where: { id: row.id }, data: { pinFailures: 0, pinLockedUntil: null } });
      return { say: `Thank you. ${HELP}` };
    }
    const failures = row.pinFailures + 1;
    const locked = failures >= PIN_TRIES;
    await db.trader.update({
      where: { id: row.id },
      data: { pinFailures: locked ? 0 : failures, pinLockedUntil: locked ? new Date(now.getTime() + PIN_LOCK_MS) : null },
    });
    return locked
      ? { say: "Too many wrong PINs. Please call again later. Goodbye.", end: true }
      : { say: "That PIN is not right. Please try again." };
  }

  private async think(text: string): Promise<Turn> {
    const start = this.history.length;
    this.history.push({ role: "user", text });
    try {
      // Two extra rounds let the model react to a tool error by asking the caller.
      for (let round = 0; round < 3; round++) {
        const completion = await this.deps.llm.complete({ system: this.system, tools: TOOLS, messages: this.history });
        if (completion.refused) {
          this.history.length = start;
          return { say: `Sorry, I can't help with that. ${HELP}` };
        }
        this.history.push({
          role: "assistant",
          text: completion.text,
          toolCalls: completion.toolCalls,
          raw: completion.raw,
        });
        if (completion.toolCalls.length === 0) return { say: toSpeech(completion.text) || HELP };

        const results: ToolResult[] = [];
        let final: Outcome | null = null;
        for (const call of completion.toolCalls) {
          if (final) {
            results.push({ id: call.id, content: "Not run: one action at a time.", isError: true });
            continue;
          }
          const outcome = await runTool(
            {
              db: this.deps.db,
              trader: this.trader,
              limits: this.deps.limits,
              now: this.deps.clock(),
              remindersEnabled: this.deps.remindersEnabled ?? true,
            },
            call.name,
            call.input,
          );
          if (outcome.kind === "error") {
            results.push({ id: call.id, content: outcome.message, isError: true });
            continue;
          }
          final = outcome;
          results.push({
            id: call.id,
            content: outcome.kind === "confirm" ? "Read back to the trader, awaiting yes. Nothing saved yet." : (outcome.detail ?? "Answered."),
          });
        }
        this.history.push({ role: "tool", results });
        if (!final) continue;

        if (final.kind === "confirm") {
          const id = await createPending(this.deps.db, this.owner, final.action, this.deps.clock());
          this.waiting = { id, readback: final.readback, mustHear: final.mustHear, heard: true };
        }
        const say = final.kind === "confirm" ? final.readback : final.kind === "say" ? final.text : HELP;
        this.history.push({ role: "assistant", text: say });
        return { say };
      }
      throw new Error("too many tool errors");
    } catch (error) {
      this.deps.log?.(`turn failed: ${(error as Error).message}`);
      this.history.length = start;
      return { say: SORRY };
    }
  }
}
