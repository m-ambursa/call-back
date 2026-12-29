/**
 * One reminder call to a debtor. The debt is not mentioned, and is not in the model's
 * context, until the person confirms who they are. No ledger tool exists here.
 */
import type { Deps } from "../agent/session.js";
import { toSpeech, type Turn } from "../agent/speech.js";
import { classifyReply, normaliseSpeech } from "../domain/confirm.js";
import { lagosClock, resolveDate, speakDate } from "../domain/dates.js";
import { listDebtors } from "../domain/ledger.js";
import { formatNaira, halfKobo, nairaToKobo } from "../domain/money.js";
import { nameKey } from "../domain/names.js";
import { commitPending, createPending, resolveAll } from "../domain/pending.js";
import type { LlmProvider, Message, ToolSpec } from "../llm/provider.js";

export const PROMISE_TOOL: ToolSpec = {
  name: "report_outcome",
  description: "Record what the person said about paying.",
  inputSchema: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["promise", "disputed", "opted_out"] },
      share: { type: "string", enum: ["full", "half", "exact"], description: "For a promise: how much" },
      amount_naira: { type: "number", description: "Only when share is exact" },
      date: { type: "string", description: "For a promise: their own words, e.g. 'today', 'Friday'. Do not convert." },
    },
    required: ["outcome"],
  },
};

const OPT_OUT = /\b(don'?t|do not|never|stop)\s+(ever\s+)?call(ing)?\b|\bremove my number\b/i;
const DISPUTE = /\b(i don'?t owe|i do not owe|i'?ve (already )?paid|i have (already )?paid|i (already )?paid)\b/i;
const THREAT = /\b(police|court|arrest|lawyer|legal action|shame|or else|consequences|report you|force)\b/i;
const MAX_TURNS = 10;

type Outcome = "DISPUTED" | "NO_ANSWER" | "OPTED_OUT" | "WRONG_PERSON" | "UNCLEAR";

export class ReminderSession {
  private stage: "identity" | "talking" | "confirming" | "done" = "identity";
  private history: Message[] = [];
  private pendingId: string | null = null;
  /** The amount in the read-back, and whether they heard it before speaking. */
  private readback = { amount: "", heard: true };
  private lastSaid = "";
  private turns = 0;
  private silences = 0;
  private identityAsks = 0;
  private readonly startedAt: Date;

  private constructor(
    private readonly deps: Deps,
    private readonly call: { id: string; traderId: string; phone: string },
    private readonly traderName: string,
    private readonly debtorName: string,
    private readonly owedKobo: bigint,
    private readonly dueDate: string | null,
  ) {
    this.startedAt = deps.clock();
  }

  static async start(deps: Deps, reminderCallId: string): Promise<{ session: ReminderSession; turn: Turn }> {
    const call = await deps.db.reminderCall.update({
      where: { id: reminderCallId, status: "QUEUED" },
      data: { status: "IN_PROGRESS" },
      include: { trader: true, customer: true },
    });
    const debtor = (await listDebtors(deps.db, call.traderId)).find((d) => d.customerId === call.customerId);
    const session = new ReminderSession(
      deps,
      call,
      call.trader.name,
      call.customer.name,
      debtor?.owedKobo ?? 0n,
      debtor?.dueDate ?? null,
    );
    if (!debtor) {
      await session.finish("UNCLEAR");
      return { session, turn: { say: "Sorry, this call is no longer needed. Goodbye.", end: true } };
    }
    return {
      session,
      turn: session.speak(
        `Hello, this is an automated assistant calling for ${call.trader.name}. Am I speaking with ${call.customer.name}?`,
      ),
    };
  }

  async noAnswer(): Promise<void> {
    await this.finish("NO_ANSWER");
  }

  async hangUp(): Promise<void> {
    await this.finish("UNCLEAR");
  }

  async silence(): Promise<Turn> {
    this.silences += 1;
    if (this.silences >= 2) return this.end("UNCLEAR", "I'll let you go. Goodbye.");
    return { say: `Are you there? ${this.lastSaid}` };
  }

  /** They spoke over us. A "yes" only counts once the amount has been heard. */
  interrupted(heard: string): void {
    if (this.stage === "confirming" && !heard.includes(this.readback.amount)) this.readback.heard = false;
  }

  async hear(text: string): Promise<Turn> {
    if (this.stage === "done") return { say: "Goodbye.", end: true };
    this.silences = 0;
    this.turns += 1;

    if (OPT_OUT.test(text)) return this.optOut();
    const tooLong = this.deps.clock().getTime() - this.startedAt.getTime() > this.deps.limits.maxCallSeconds * 1000;
    if (tooLong || this.turns > MAX_TURNS) {
      return this.end("UNCLEAR", `Thank you for your time. ${this.traderName} will follow up. Goodbye.`);
    }

    if (this.stage === "identity") return this.identify(text);
    if (DISPUTE.test(text)) return this.dispute();

    if (this.stage === "confirming") {
      const reply = classifyReply(text);
      if (reply === "yes" && this.readback.heard) return this.savePromise();
      if (reply === "yes") {
        this.readback.heard = true;
        return { say: this.lastSaid };
      }
      if (reply === "repeat" || reply === "filler") return { say: this.lastSaid };
      await this.cancelPending();
      if (reply === "no") return this.speak("Okay. When do you expect to pay, and how much?");
    }
    return this.think(text);
  }

  private async identify(text: string): Promise<Turn> {
    const said = normaliseSpeech(text);
    const me = nameKey(this.debtorName);
    const isThem =
      classifyReply(text) === "yes" ||
      /^(yes )?(speaking|this is (he|she|me)|it's me|na me)( speaking)?$/.test(said) ||
      [`this is ${me}`, `yes this is ${me}`, `${me} speaking`, `yes ${me}`].includes(nameKey(text));
    if (isThem) {
      this.stage = "talking";
      const due = this.dueDate ? `, due ${speakDate(this.dueDate)}` : "";
      const say = `Thank you, ${this.traderName} has recorded a balance of ${formatNaira(this.owedKobo)} for you${due}. When do you expect to pay?`;
      this.history.push({ role: "user", text: "(The person confirmed who they are.)" }, { role: "assistant", text: say });
      return this.speak(say);
    }
    if (classifyReply(text) === "no" || /\b(wrong number|not me|no be me)\b/.test(said) || said.startsWith("no ")) {
      return this.end("WRONG_PERSON", "Sorry to have bothered you. Goodbye.");
    }
    this.identityAsks += 1;
    if (this.identityAsks >= 2) return this.end("UNCLEAR", "Sorry to have bothered you. Goodbye.");
    return this.speak(
      `I'm an automated assistant calling for ${this.traderName}. Please, am I speaking with ${this.debtorName}?`,
    );
  }

  private system(): string {
    return [
      `You are an automated assistant on a phone call for ${this.traderName}, speaking with ${this.debtorName}.`,
      `Today is ${speakDate(lagosClock(this.deps.clock()).date)} in Lagos.`,
      `They owe ${formatNaira(this.owedKobo)}${this.dueDate ? `, due ${speakDate(this.dueDate)}` : ""}.`,
      "Find out when and how much they will pay, and report it with report_outcome. Also report a dispute or a request not to be called.",
      "Be warm and polite. Never threaten, pressure, shame or argue. Accept whatever they offer.",
      "Do not calculate money: for 'half' or 'all' use the share field.",
      "You cannot change what they owe. A promise is not a payment.",
      "Reply in one or two short spoken sentences with no markdown.",
    ].join("\n");
  }

  private async think(text: string): Promise<Turn> {
    const start = this.history.length;
    this.history.push({ role: "user", text });
    let completion: Awaited<ReturnType<LlmProvider["complete"]>>;
    try {
      completion = await this.deps.llm.complete({ system: this.system(), tools: [PROMISE_TOOL], messages: this.history });
      if (completion.refused) throw new Error("model declined");
    } catch (error) {
      this.deps.log?.(`reminder turn failed: ${(error as Error).message}`);
      this.history.length = start;
      return this.speak("Sorry, could you say that again?");
    }
    this.history.push({ role: "assistant", text: completion.text, toolCalls: completion.toolCalls, raw: completion.raw });

    const [call, ...rest] = completion.toolCalls;
    if (!call) {
      const say = toSpeech(completion.text);
      return this.speak(!say || THREAT.test(say) ? "When do you think you can pay?" : say);
    }
    this.history.push({
      role: "tool",
      results: [call, ...rest].map((c) => ({ id: c.id, content: "Received." })),
    });
    const input = (call.input ?? {}) as { outcome?: string; share?: string; amount_naira?: number; date?: string };
    if (input.outcome === "opted_out") return this.optOut();
    if (input.outcome === "disputed") return this.dispute();

    const date = input.date ? resolveDate(input.date, this.deps.clock()) : null;
    let amount: bigint | null = null;
    if (input.share === "full") amount = this.owedKobo;
    else if (input.share === "half") amount = halfKobo(this.owedKobo);
    else if (input.amount_naira !== undefined) {
      try {
        amount = nairaToKobo(Number(input.amount_naira));
      } catch {
        amount = null;
      }
    }
    const answer = (say: string) => {
      this.history.push({ role: "assistant", text: say });
      return this.speak(say);
    };
    if (!amount || amount > this.owedKobo) return answer("How much do you expect to pay?");
    if (!date) return answer("Which day will you pay?");

    this.pendingId = await createPending(
      this.deps.db,
      this.owner,
      { kind: "PROMISE", reminderCallId: this.call.id, amountKobo: String(amount), date },
      this.deps.clock(),
    );
    this.stage = "confirming";
    this.readback = { amount: formatNaira(amount), heard: true };
    const today = date === lagosClock(this.deps.clock()).date ? "today, " : "on ";
    return answer(`So you'll pay ${formatNaira(amount)} ${today}${speakDate(date)}. Is that right?`);
  }

  private get owner() {
    return { traderId: this.call.traderId, sessionId: this.call.id };
  }

  private async cancelPending(): Promise<void> {
    this.pendingId = null;
    this.stage = "talking";
    await resolveAll(this.deps.db, this.owner, "CANCELLED", this.deps.clock());
  }

  private async savePromise(): Promise<Turn> {
    const result = await commitPending(this.deps.db, this.owner, this.pendingId!, this.deps.clock(), this.deps.limits);
    if (!result.ok) return this.end("UNCLEAR", `Sorry, I couldn't note that. ${this.traderName} will follow up. Goodbye.`);
    this.stage = "done";
    return { say: `Thank you, I've noted it for ${this.traderName}. Goodbye.`, end: true };
  }

  private async optOut(): Promise<Turn> {
    const phone = this.call.phone;
    await this.deps.db.optOut.upsert({ where: { phone }, create: { phone }, update: {} });
    return this.end("OPTED_OUT", "Understood. We won't call you again. Goodbye.");
  }

  private dispute(): Promise<Turn> {
    return this.end("DISPUTED", `I've noted that you disagree, and ${this.traderName} will follow up. Goodbye.`);
  }

  private speak(say: string): Turn {
    this.lastSaid = say;
    return { say };
  }

  private async end(outcome: Outcome, say: string): Promise<Turn> {
    await this.finish(outcome);
    return { say, end: true };
  }

  private async finish(outcome: Outcome): Promise<void> {
    if (this.stage === "done") return;
    this.stage = "done";
    await resolveAll(this.deps.db, this.owner, "CANCELLED", this.deps.clock());
    await this.deps.db.reminderCall.updateMany({
      where: { id: this.call.id, status: { not: "ENDED" } },
      data: { status: "ENDED", outcome, endedAt: this.deps.clock() },
    });
  }
}
