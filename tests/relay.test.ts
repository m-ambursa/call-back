import { describe, expect, it, vi } from "vitest";
import { hashPin } from "../src/agent/pin.js";
import type { Deps } from "../src/agent/session.js";
import type { LlmProvider } from "../src/llm/provider.js";
import { RelayCall } from "../src/server/relay.js";
import { db, limitsFor, newTrader, NOW, scriptedLlm } from "./helpers.js";

const { tool } = scriptedLlm();
const rice = () =>
  tool("record_debt", { customer_name: "Musa", item: "rice", amount_naira: 160_000, due_date: "Friday" });

async function connect(
  llm: LlmProvider,
  options: { silenceMs?: number; maxSeconds?: number; pin?: string } = {},
) {
  const trader = await newTrader("Aisha Stores");
  if (options.pin) await db.trader.update({ where: { id: trader.id }, data: { pinHash: hashPin(options.pin) } });
  const sent: { type: string; token?: string }[] = [];
  const socket = { closed: false, send: (d: string) => void sent.push(JSON.parse(d)), close: () => void (socket.closed = true) };
  const deps: Deps = { db, llm, limits: limitsFor(), clock: () => NOW, remindersEnabled: false };
  const call = new RelayCall(deps, socket, {
    accountSid: "AC_test",
    silenceMs: options.silenceMs ?? 60_000,
    maxSeconds: options.maxSeconds ?? 600,
    claim: (token) => (token === "good" ? { kind: "trader", phone: trader.phone } : null),
    speechMs: () => 0,
  });
  const send = (message: object) => call.receive(JSON.stringify(message));
  const setup = (token = "good", accountSid = "AC_test") =>
    send({ type: "setup", accountSid, callSid: "CA1", customParameters: { token } });
  const say = (voicePrompt: string) => send({ type: "prompt", voicePrompt, lang: "en-US", last: true });
  /** Waits for the nth thing spoken. */
  const spoken = (n: number) =>
    vi.waitFor(() => {
      const texts = sent.filter((m) => m.type === "text");
      expect(texts.length).toBeGreaterThanOrEqual(n);
      return texts[n - 1]!.token!;
    }, { timeout: 4000 });
  const saved = () => db.ledgerEntry.count({ where: { traderId: trader.id } });
  return { trader, call, socket, sent, send, setup, say, spoken, saved };
}

describe("relay call", () => {
  it("greets the trader and saves after a spoken yes", async () => {
    const t = await connect(scriptedLlm(rice()).llm);
    t.setup();
    expect(await t.spoken(1)).toContain("Hello Aisha Stores");
    t.say("Musa took rice");
    expect(await t.spoken(2)).toContain("160,000 naira");
    t.say("yes");
    expect(await t.spoken(3)).toContain("Saved");
    expect(await t.saved()).toBe(1);
    await t.call.disconnected();
  });

  it.each([
    ["a wrong token", "bad", "AC_test"],
    ["another account", "good", "AC_other"],
  ])("closes on %s", async (_name, token, accountSid) => {
    const t = await connect(scriptedLlm().llm);
    t.setup(token, accountSid);
    t.say("who owes me");
    expect(t.socket.closed).toBe(true);
    expect(t.sent).toEqual([]);
    await t.call.disconnected();
  });

  it("does not count a yes said before the read-back was sent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const script = scriptedLlm(rice());
    const slow: LlmProvider = {
      complete: async (request) => {
        await gate;
        return script.llm.complete(request);
      },
    };
    const t = await connect(slow);
    t.setup();
    await t.spoken(1);
    t.say("Musa took rice");
    t.say("yes");
    release();
    expect(await t.spoken(3)).toContain("160,000 naira");
    expect(await t.saved()).toBe(0);
    t.say("yes");
    await t.spoken(4);
    expect(await t.saved()).toBe(1);
    await t.call.disconnected();
  });

  it("re-reads if the caller talks over the amount, and accepts keypad 1", async () => {
    const t = await connect(scriptedLlm(rice()).llm);
    t.setup();
    await t.spoken(1);
    t.say("Musa took rice");
    await t.spoken(2);
    t.send({ type: "interrupt", utteranceUntilInterrupt: "Musa owes", durationUntilInterruptMs: 300 });
    t.say("yes");
    expect(await t.spoken(3)).toContain("160,000 naira");
    expect(await t.saved()).toBe(0);
    t.send({ type: "dtmf", digit: "1" });
    expect(await t.spoken(4)).toContain("Saved");
    await t.call.disconnected();
  });

  it("takes a PIN from the keypad", async () => {
    const t = await connect(scriptedLlm().llm, { pin: "4821" });
    t.setup();
    expect(await t.spoken(1)).toContain("PIN");
    for (const digit of "4821#") t.send({ type: "dtmf", digit });
    expect(await t.spoken(2)).toContain("Thank you");
    await t.call.disconnected();
  });

  it("cancels what was waiting when the line drops", async () => {
    const t = await connect(scriptedLlm(rice()).llm);
    t.setup();
    await t.spoken(1);
    t.say("Musa took rice");
    await t.call.disconnected(); // drops while the model is still working
    const rows = await db.pendingAction.findMany({ where: { traderId: t.trader.id } });
    expect(rows.map((r) => r.status)).toEqual(["CANCELLED"]);
    expect(await t.saved()).toBe(0);
  });

  it("asks once after silence, then says goodbye and ends", async () => {
    const t = await connect(scriptedLlm().llm, { silenceMs: 100 });
    t.setup();
    expect(await t.spoken(2)).toContain("Are you still there?");
    expect(await t.spoken(3)).toContain("Goodbye");
    await vi.waitFor(() => expect(t.sent.at(-1)).toEqual({ type: "end" }));
    await t.call.disconnected();
  });

  it("ends a call that runs too long", async () => {
    const t = await connect(scriptedLlm().llm, { maxSeconds: 1 });
    t.setup();
    expect(await t.spoken(2)).toContain("time limit");
    await t.call.disconnected();
  });

  it("does not promise a reminder call that phone lines cannot place yet", async () => {
    const t = await connect(scriptedLlm(tool("make_reminder_call", { customer_name: "Musa" })).llm);
    t.setup();
    await t.spoken(1);
    t.say("call Musa");
    expect(await t.spoken(2)).toContain("can't place reminder calls");
    await t.call.disconnected();
  });
});
