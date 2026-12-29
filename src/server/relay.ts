/**
 * One ConversationRelay connection. Turns Twilio's messages into calls on a TraderSession
 * and looks after turn order, silence, keypad digits and the length of the call.
 */
import { z } from "zod";
import { type Deps, TraderSession } from "../agent/session.js";
import type { Turn } from "../agent/speech.js";
import { ReminderSession } from "../reminders/session.js";

const incoming = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("setup"),
    accountSid: z.string(),
    callSid: z.string(),
    customParameters: z.record(z.string(), z.string()).nullish(),
  }),
  z.object({ type: z.literal("prompt"), voicePrompt: z.string(), last: z.boolean().default(true) }),
  z.object({ type: z.literal("dtmf"), digit: z.string() }),
  z.object({ type: z.literal("interrupt"), utteranceUntilInterrupt: z.string().default("") }),
  z.object({ type: z.literal("error"), description: z.string().default("") }),
  z.object({ type: z.literal("info") }),
]);

const DIGIT_PAUSE_MS = 1500;
const SETUP_DEADLINE_MS = 10_000;

/** Twilio documents no "finished speaking" message, so estimate it from the words. */
export const speechMs = (text: string): number =>
  500 + (text.length + 2 * (text.match(/\d/g)?.length ?? 0)) * 70;

/** Who a one-time token belongs to. */
export type Claim = { kind: "trader"; phone: string } | { kind: "reminder"; reminderCallId: string };

interface Conversation {
  hear(text: string): Promise<Turn>;
  silence(): Promise<Turn>;
  interrupted(heard: string): void;
  hangUp(): Promise<void>;
}

/** Long enough for the trader's line to be free again. */
const REDIAL_PAUSE_MS = 3000;

export interface RelayOptions {
  accountSid: string;
  silenceMs: number;
  maxSeconds: number;
  /** Returns who is on the line if the one-time token belongs to this call. */
  claim: (token: string, callSid: string) => Claim | null;
  /** Places a confirmed reminder call. */
  dial?: ((reminderCallId: string) => Promise<void>) | undefined;
  redialPauseMs?: number;
  speechMs?: (text: string) => number;
}

export interface Socket {
  send(data: string): void;
  close(): void;
}

export class RelayCall {
  private session: Conversation | null = null;
  private callerPhone: string | null = null;
  /** A reminder to the trader's own number, placed once they have hung up. */
  private dialAfterHangUp: string | null = null;
  private started = false;
  private ended = false;
  private closed = false;
  private replies = 0;
  private digits = "";
  private queue: Promise<void> = Promise.resolve();
  private timers: Partial<Record<"silence" | "digits" | "limit" | "setup" | "hangup", NodeJS.Timeout>> = {};

  constructor(
    private readonly deps: Deps,
    private readonly socket: Socket,
    private readonly options: RelayOptions,
  ) {
    this.after("setup", SETUP_DEADLINE_MS, () => this.socket.close());
  }

  receive(data: string): void {
    let message: z.infer<typeof incoming>;
    try {
      message = incoming.parse(JSON.parse(data));
    } catch {
      this.deps.log?.("ignored an unreadable relay message");
      return;
    }

    if (message.type === "setup") {
      if (this.started) return;
      this.started = true;
      this.clear("setup");
      const token = message.customParameters?.token ?? "";
      const claim = message.accountSid === this.options.accountSid ? this.options.claim(token, message.callSid) : null;
      if (!claim) {
        this.deps.log?.("rejected a relay session with no valid call token");
        this.socket.close();
        return;
      }
      this.enqueue(async () => {
        let result: { session: Conversation; turn: Turn };
        let seconds = this.options.maxSeconds;
        if (claim.kind === "trader") {
          const started = await TraderSession.start(this.deps, claim.phone);
          if (!started) return this.socket.close();
          this.callerPhone = claim.phone;
          result = started;
        } else {
          result = await ReminderSession.start(this.deps, claim.reminderCallId);
          seconds = this.deps.limits.maxCallSeconds;
        }
        this.session = result.session;
        this.after("limit", seconds * 1000, () => this.timeUp());
        this.say(result.turn);
      });
      return;
    }
    if (!this.started || this.ended) return;

    switch (message.type) {
      case "prompt":
        this.clear("silence");
        if (!message.last) return this.listen(this.options.silenceMs);
        return this.heard(message.voicePrompt);
      case "dtmf":
        this.clear("silence");
        if (message.digit === "#") return this.flushDigits();
        if (message.digit === "*") return this.heard("*");
        if (/^\d$/.test(message.digit)) {
          this.digits += message.digit;
          this.after("digits", DIGIT_PAUSE_MS, () => this.flushDigits());
        }
        return;
      case "interrupt": {
        const spoken = message.utteranceUntilInterrupt;
        this.listen(this.options.silenceMs);
        this.enqueue(async () => this.session?.interrupted(spoken));
        return;
      }
      case "error":
        this.deps.log?.(`relay error: ${message.description}`);
    }
  }

  /** The caller hung up or the connection dropped. */
  disconnected(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.clearAll();
      // Queued behind any turn in progress, so whatever it prepared is cancelled too.
      this.enqueue(async () => {
        await this.session?.hangUp();
        const reminder = this.dialAfterHangUp;
        this.dialAfterHangUp = null;
        if (reminder) setTimeout(() => void this.place(reminder), this.options.redialPauseMs ?? REDIAL_PAUSE_MS);
      });
    }
    return this.queue;
  }

  private flushDigits(): void {
    this.clear("digits");
    const digits = this.digits;
    this.digits = "";
    if (digits) this.heard(digits);
  }

  private heard(text: string): void {
    const spokenAfter = this.replies;
    this.enqueue(async () => {
      if (!this.session || this.ended) return;
      // Said before our latest reply went out, so it cannot be a yes to it.
      if (spokenAfter < this.replies) this.session.interrupted("");
      const turn = await this.session.hear(text);
      if (!turn.dial) return this.say(turn);
      if (turn.dial.phone === this.callerPhone) {
        this.dialAfterHangUp = turn.dial.reminderCallId;
        return this.say({ say: `${turn.say} Please hang up so the call can come through.` });
      }
      this.say(turn);
      if (!(await this.place(turn.dial.reminderCallId))) this.say({ say: "Sorry, I couldn't place that call." });
    });
  }

  private async place(reminderCallId: string): Promise<boolean> {
    try {
      if (!this.options.dial) throw new Error("no dialler");
      await this.options.dial(reminderCallId);
      return true;
    } catch (error) {
      this.deps.log?.(`could not place a reminder call: ${(error as Error).message}`);
      return false;
    }
  }

  private say(turn: Turn): void {
    if (this.closed || this.ended) return;
    this.replies += 1;
    this.socket.send(JSON.stringify({ type: "text", token: turn.say, last: true }));
    const duration = (this.options.speechMs ?? speechMs)(turn.say);
    if (turn.end) {
      this.ended = true;
      this.clearAll();
      // Let the goodbye play before handing the call back.
      this.after("hangup", duration, () => this.socket.send(JSON.stringify({ type: "end" })));
    } else {
      this.listen(duration + this.options.silenceMs);
    }
  }

  private listen(wait: number): void {
    this.after("silence", wait, () =>
      this.enqueue(async () => {
        if (this.session && !this.ended && !this.closed) this.say(await this.session.silence());
      }),
    );
  }

  private timeUp(): void {
    this.enqueue(async () => {
      await this.session?.hangUp();
      this.say({ say: "We've reached the time limit. Anything not confirmed was not saved. Goodbye.", end: true });
    });
  }

  private enqueue(task: () => Promise<unknown>): void {
    this.queue = this.queue.then(async () => {
      try {
        await task();
      } catch (error) {
        this.deps.log?.(`relay turn failed: ${(error as Error).message}`);
        this.say({ say: "Sorry, something went wrong. Goodbye.", end: true });
      }
    });
  }

  private after(name: keyof RelayCall["timers"], ms: number, run: () => void): void {
    this.clear(name);
    this.timers[name] = setTimeout(run, ms);
  }

  private clear(name: keyof RelayCall["timers"]): void {
    clearTimeout(this.timers[name]);
  }

  private clearAll(): void {
    Object.values(this.timers).forEach(clearTimeout);
  }
}
