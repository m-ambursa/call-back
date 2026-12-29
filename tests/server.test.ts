import twilio from "twilio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { listDebtors } from "../src/domain/ledger.js";
import { buildApp } from "../src/server/app.js";
import { db, limitsFor, newTrader, NOW, randomPhone, scriptedLlm } from "./helpers.js";

const AUTH = "test-auth-token";
const BASE = "https://callbook.test";
const RELAY = "wss://callbook.test/twilio/relay";
const config = (enrol: boolean) => ({
  twilio: { accountSid: "AC_test", authToken: AUTH, publicUrl: BASE, phoneNumber: undefined },
  voice: { language: "en-US", voice: undefined, silenceMs: 60_000, maxSeconds: 600 },
  sessionSecret: undefined,
  demo: { enrol, maxTraders: 1_000_000 },
});
const deps = () => ({ db, llm: scriptedLlm().llm, limits: limitsFor(), clock: () => NOW });
const sign = (url: string, params: Record<string, string> = {}) => twilio.getExpectedTwilioSignature(AUTH, url, params);

let app: Awaited<ReturnType<typeof buildApp>>;
let demoApp: typeof app;
let port: number;

beforeAll(async () => {
  app = await buildApp(deps(), config(false));
  demoApp = await buildApp(deps(), config(true));
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});
afterAll(async () => {
  await app.close();
  await demoApp.close();
});

function incomingCall(target: typeof app, From: string, signature?: string) {
  const params = { From, CallSid: "CA123" };
  return target.inject({
    method: "POST",
    url: "/twilio/voice",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signature ?? sign(`${BASE}/twilio/voice`, params),
    },
    payload: new URLSearchParams(params).toString(),
  });
}

/** Resolves with the first message, or "rejected" if the handshake is refused. */
function open(signature: string | null, first?: object) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay`, {
    headers: signature ? { "x-twilio-signature": signature } : {},
  });
  return new Promise<string>((resolve) => {
    socket.on("open", () => first && socket.send(JSON.stringify(first)));
    socket.on("message", (data) => {
      resolve(data.toString());
      socket.close();
    });
    socket.on("close", () => resolve("closed"));
    socket.on("error", () => resolve("rejected"));
  });
}

describe("webhook", () => {
  it("rejects a missing or forged signature", async () => {
    const trader = await newTrader();
    expect((await incomingCall(app, trader.phone, "forged")).statusCode).toBe(403);
    const action = await app.inject({ method: "POST", url: "/twilio/connect-action" });
    expect(action.statusCode).toBe(403);
  });

  it("connects a registered trader to ConversationRelay", async () => {
    const trader = await newTrader();
    const res = await incomingCall(app, trader.phone);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`<ConversationRelay url="${RELAY}"`);
    expect(res.body).toContain('<Parameter name="token"');
    expect(res.body).not.toMatch(/record/i);
  });

  it("turns strangers away unless demo enrolment is on", async () => {
    const phone = randomPhone();
    expect((await incomingCall(app, phone)).body).toContain("not registered");
    expect(await db.trader.findUnique({ where: { phone } })).toBeNull();

    expect((await incomingCall(demoApp, phone)).body).toContain("ConversationRelay");
    const trader = await db.trader.findUniqueOrThrow({ where: { phone } });
    expect(await listDebtors(db, trader.id)).toHaveLength(2);
    expect((await incomingCall(demoApp, "anonymous")).body).toContain("not registered");
  });
});

describe("websocket", () => {
  it("refuses an unsigned or forged handshake", async () => {
    expect(await open(null)).toBe("rejected");
    expect(await open("forged")).toBe("rejected");
  });

  it("serves a signed call once per token", async () => {
    const trader = await newTrader("Aisha Stores");
    const token = (await incomingCall(app, trader.phone)).body.match(/name="token" value="([^"]+)"/)![1]!;
    const setup = { type: "setup", accountSid: "AC_test", callSid: "CA123", customParameters: { token } };

    expect(await open(sign(RELAY), setup)).toContain("Hello Aisha Stores");
    expect(await open(sign(RELAY), setup)).toBe("closed");
  });
});
