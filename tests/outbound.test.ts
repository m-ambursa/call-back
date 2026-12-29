/** A confirmed reminder, from the trader's line to the debtor's, with Twilio faked. */
import twilio from "twilio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { Completion, LlmProvider } from "../src/llm/provider.js";
import { checkReminder } from "../src/reminders/policy.js";
import { buildApp } from "../src/server/app.js";
import type { CallsApi } from "../src/server/dialler.js";
import { db, limitsFor, newTrader, NOW, randomPhone, scriptedLlm } from "./helpers.js";

const AUTH = "test-auth-token";
const BASE = "https://callbook.test";
const script: Completion[] = [];
const llm: LlmProvider = { complete: async () => script.shift()! };
const { tool } = scriptedLlm();

const placed: Parameters<CallsApi["create"]>[0][] = [];
let fail = false;
const calls: CallsApi = {
  async create(params) {
    if (fail) throw new Error("twilio says no");
    placed.push(params);
    return { sid: `CA_out_${randomPhone()}` };
  },
};

const debtorPhone = randomPhone();
let app: Awaited<ReturnType<typeof buildApp>>;
let port: number;

beforeAll(async () => {
  app = await buildApp(
    { db, llm, limits: { ...limitsFor(debtorPhone), perDebtorPerDay: 100 }, clock: () => NOW },
    {
      twilio: { accountSid: "AC_test", authToken: AUTH, publicUrl: BASE, phoneNumber: "+15005550006" },
      voice: { language: "en-US", voice: undefined, silenceMs: 60_000, maxSeconds: 600 },
      sessionSecret: undefined,
  demo: { enrol: false, maxTraders: 1 },
    },
    calls,
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});
afterAll(() => app.close());

function post(path: string, params: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: path,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH, BASE + path, params),
    },
    payload: new URLSearchParams(params).toString(),
  });
}

/** Acts as ConversationRelay for one call. */
async function relay(twiml: string, callSid: string) {
  const url = "wss://callbook.test/twilio/relay";
  const socket = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay`, {
    headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH, url, {}) },
  });
  const heard: string[] = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.type === "text") heard.push(message.token);
  });
  await new Promise((resolve) => socket.on("open", resolve));
  const token = twiml.match(/name="token" value="([^"]+)"/)![1]!;
  socket.send(JSON.stringify({ type: "setup", accountSid: "AC_test", callSid, customParameters: { token } }));
  const next = (n: number) =>
    vi.waitFor(() => {
      expect(heard.length).toBeGreaterThanOrEqual(n);
      return heard[n - 1]!;
    }, { timeout: 4000 });
  const say = (voicePrompt: string) => socket.send(JSON.stringify({ type: "prompt", voicePrompt, last: true }));
  return { say, next, close: () => socket.close() };
}

async function confirmReminder(name: string, debtor: string) {
  const trader = await newTrader("Aisha Stores");
  script.push(
    tool("record_debt", { customer_name: name, item: "rice", amount_naira: 160_000, due_date: "Friday", phone: debtor }),
    tool("make_reminder_call", { customer_name: name }),
  );
  const answer = await post("/twilio/voice", { From: trader.phone, CallSid: "CA_in" });
  const line = await relay(answer.body, "CA_in");
  await line.next(1);
  line.say("Musa took rice");
  await line.next(2);
  line.say("yes");
  await line.next(3);
  line.say("call Musa");
  await line.next(4);
  line.say("yes");
  return { trader, line };
}

const reminderOf = (traderId: string) => db.reminderCall.findFirstOrThrow({ where: { traderId } });

describe("outbound reminders", () => {
  it("dials after the yes, then records the debtor's promise", async () => {
    const before = placed.length;
    const t = await confirmReminder("Musa", debtorPhone);
    await t.line.next(5);
    await vi.waitFor(() => expect(placed.length).toBe(before + 1));
    const dialled = placed.at(-1)!;
    expect(dialled).toMatchObject({ to: debtorPhone, from: "+15005550006", timeLimit: 180 });
    expect(dialled).not.toHaveProperty("record");

    const call = await vi.waitFor(async () => {
      const row = await reminderOf(t.trader.id);
      expect(row.callSid).not.toBeNull();
      return row;
    });
    const answer = await post(`/twilio/reminder?call=${call.id}`, { CallSid: call.callSid! });
    const debtor = await relay(answer.body, call.callSid!);
    expect(await debtor.next(1)).toContain("automated assistant calling for Aisha Stores");
    debtor.say("yes speaking");
    expect(await debtor.next(2)).toContain("160,000 naira");
    script.push(tool("report_outcome", { outcome: "promise", share: "half", date: "today" }));
    debtor.say("half today");
    await debtor.next(3);
    debtor.say("yes");
    await debtor.next(4);
    expect(await reminderOf(t.trader.id)).toMatchObject({ outcome: "PROMISED", promisedKobo: 8_000_000n });
    debtor.close();
    t.line.close();
  });

  it.each([["no-answer", "NO_ANSWER"], ["busy", "NO_ANSWER"], ["failed", "FAILED"]])(
    "records %s",
    async (CallStatus, outcome) => {
      const t = await confirmReminder("Musa", debtorPhone);
      await t.line.next(5);
      const call = await reminderOf(t.trader.id);
      expect((await post(`/twilio/reminder-status?call=${call.id}`, { CallStatus })).statusCode).toBe(204);
      expect((await reminderOf(t.trader.id)).outcome).toBe(outcome);
      t.line.close();
    },
  );

  it("tells the trader when the call cannot be placed", async () => {
    fail = true;
    const t = await confirmReminder("Musa", debtorPhone);
    expect(await t.line.next(6)).toContain("couldn't place");
    expect((await reminderOf(t.trader.id)).outcome).toBe("FAILED");
    fail = false;
    t.line.close();
  });

  it("waits for a trader to hang up before calling their own number", async () => {
    const before = placed.length;
    const trader = await newTrader("Aisha Stores");
    script.push(
      tool("record_debt", { customer_name: "Musa", item: "rice", amount_naira: 100, due_date: "Friday" }),
      tool("make_reminder_call", { customer_name: "Musa", phone: "me" }),
    );
    const answer = await post("/twilio/voice", { From: trader.phone, CallSid: "CA_in" });
    const line = await relay(answer.body, "CA_in");
    await line.next(1);
    line.say("Musa took rice");
    await line.next(2);
    line.say("yes");
    await line.next(3);
    line.say("call Musa on my number");
    await line.next(4);
    line.say("yes");
    expect(await line.next(5)).toContain("Please hang up");
    expect(placed.length).toBe(before);
    line.close();
    await vi.waitFor(() => expect(placed.at(-1)?.to).toBe(trader.phone), { timeout: 8000 });
  }, 15_000);

  it("rejects unsigned reminder webhooks", async () => {
    for (const url of ["/twilio/reminder?call=x", "/twilio/reminder-status?call=x"]) {
      expect((await app.inject({ method: "POST", url })).statusCode).toBe(403);
    }
  });

  it("lets demo callers ring only themselves", async () => {
    const limits = limitsFor(debtorPhone);
    const demo = { id: "none", phone: randomPhone(), demo: true };
    expect(await checkReminder(db, limits, demo, debtorPhone, NOW)).toBe("not_allowed");
    expect(await checkReminder(db, limits, demo, demo.phone, NOW)).toBeNull();
  });
});
