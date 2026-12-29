import { randomBytes } from "node:crypto";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import twilio from "twilio";
import type { Deps } from "../agent/session.js";
import type { ServerConfig } from "../config.js";
import { enrolDemoTrader } from "../db/demo.js";
import { listCustomers } from "../domain/ledger.js";
import { maskPhone, normalisePhone } from "../domain/phone.js";
import { type CallsApi, createDialler } from "./dialler.js";
import { type Claim, RelayCall } from "./relay.js";
import { registerWeb } from "../web/routes.js";

const TOKEN_TTL_MS = 2 * 60_000;

type AppConfig = Pick<ServerConfig, "twilio" | "voice" | "demo" | "sessionSecret">;

export async function buildApp(baseDeps: Deps, config: AppConfig, calls?: CallsApi) {
  const { accountSid, authToken, publicUrl, phoneNumber } = config.twilio;
  const dial =
    calls && phoneNumber
      ? createDialler(baseDeps.db, {
          calls,
          from: phoneNumber,
          publicUrl,
          maxCallSeconds: baseDeps.limits.maxCallSeconds,
        })
      : undefined;
  const deps: Deps = { ...baseDeps, remindersEnabled: dial !== undefined };
  const socketUrl = publicUrl.replace(/^https/, "wss");

  // A signature over the fixed socket URL never changes, so each call also gets a
  // one-time token. It also carries who is on the line, from the signed webhook.
  const tokens = new Map<string, { callSid: string; claim: Claim; expires: number }>();
  const issue = (callSid: string, claim: Claim): string => {
    const now = Date.now();
    for (const [key, value] of tokens) if (value.expires < now) tokens.delete(key);
    const token = randomBytes(24).toString("base64url");
    tokens.set(token, { callSid, claim, expires: now + TOKEN_TTL_MS });
    return token;
  };
  const claim = (token: string, callSid: string): Claim | null => {
    const entry = tokens.get(token);
    tokens.delete(token);
    return entry && entry.callSid === callSid && entry.expires >= Date.now() ? entry.claim : null;
  };

  const signed = (request: FastifyRequest, urls: string[], params: Record<string, string>): boolean => {
    const signature = request.headers["x-twilio-signature"];
    return typeof signature === "string" && urls.some((url) => twilio.validateRequest(authToken, signature, url, params));
  };
  const signedPost = (request: FastifyRequest): boolean =>
    signed(request, [publicUrl + request.url], (request.body ?? {}) as Record<string, string>);

  /** TwiML that hands the call to our WebSocket. */
  const connect = (reply: FastifyReply, callSid: string, who: Claim, hints: string[]): string => {
    const response = new twilio.twiml.VoiceResponse();
    const relay = response.connect({ action: `${publicUrl}/twilio/connect-action` }).conversationRelay({
      url: `${socketUrl}/twilio/relay`,
      language: config.voice.language,
      ...(config.voice.voice ? { voice: config.voice.voice } : {}),
      interruptible: "any",
      dtmfDetection: true,
      elevenlabsTextNormalization: "on",
      hints: [...new Set(["naira", ...hints.map((h) => h.replace(/,/g, " "))])].join(", "),
    });
    relay.parameter({ name: "token", value: issue(callSid, who) });
    reply.type("text/xml");
    return response.toString();
  };
  const hangUpWith = (reply: FastifyReply, words?: string): string => {
    const response = new twilio.twiml.VoiceResponse();
    if (words) response.say(words);
    response.hangup();
    reply.type("text/xml");
    return response.toString();
  };

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });
  await app.register(formbody);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.get("/health", async () => ({ ok: true }));
  await registerWeb(app, {
    db: deps.db,
    // Without a set secret, a restart signs everyone out.
    secret: config.sessionSecret ?? randomBytes(32).toString("hex"),
    clock: deps.clock,
    secure: publicUrl.startsWith("https://"),
  });

  app.post("/twilio/voice", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { From = "", CallSid = "" } = request.body as Record<string, string>;
    const phone = normalisePhone(From);

    let trader = phone ? await deps.db.trader.findUnique({ where: { phone } }) : null;
    if (!trader && phone && config.demo.enrol) {
      if (await enrolDemoTrader(deps.db, phone, config.demo.maxTraders, deps.clock())) {
        deps.log?.(`enrolled demo caller ${maskPhone(phone)}`);
        trader = await deps.db.trader.findUnique({ where: { phone } });
      }
    }
    if (!trader || !phone) return hangUpWith(reply, "This number is not registered with CallBook. Goodbye.");

    // Customer names help speech recognition with Nigerian names.
    const names = (await listCustomers(deps.db, trader.id)).slice(-40).map((c) => c.name.replace(/,/g, " "));
    return connect(reply, CallSid, { kind: "trader", phone }, ["credit", "who owes me", ...names]);
  });

  // The debtor picked up.
  app.post<{ Querystring: { call?: string } }>("/twilio/reminder", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { CallSid = "" } = request.body as Record<string, string>;
    const id = request.query.call ?? "";
    const call = await deps.db.reminderCall.findFirst({
      where: { id, status: "QUEUED", OR: [{ callSid: CallSid }, { callSid: null }] },
      include: { customer: true, trader: true },
    });
    if (!call) return hangUpWith(reply);
    await deps.db.reminderCall.update({ where: { id: call.id }, data: { callSid: CallSid } });
    return connect(reply, CallSid, { kind: "reminder", reminderCallId: call.id }, [call.customer.name, call.trader.name]);
  });

  // The reminder call is over, whether or not anyone answered.
  app.post<{ Querystring: { call?: string } }>("/twilio/reminder-status", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { CallStatus = "" } = request.body as Record<string, string>;
    const outcomes = { "no-answer": "NO_ANSWER", busy: "NO_ANSWER", canceled: "NO_ANSWER", failed: "FAILED", completed: "UNCLEAR" } as const;
    const outcome = outcomes[CallStatus as keyof typeof outcomes];
    if (outcome) {
      // Only a call that never reached the conversation; a live one records its own result.
      await deps.db.reminderCall.updateMany({
        where: { id: request.query.call ?? "", status: "QUEUED" },
        data: { status: "ENDED", outcome, endedAt: deps.clock() },
      });
    }
    return reply.code(204).send();
  });

  app.post("/twilio/connect-action", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { SessionStatus, ErrorCode } = request.body as Record<string, string>;
    deps.log?.(`call finished: session ${SessionStatus ?? "unknown"}${ErrorCode ? `, error ${ErrorCode}` : ""}`);
    return hangUpWith(reply);
  });

  app.get(
    "/twilio/relay",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const url = socketUrl + request.url;
        // Twilio does not document whether it signs a trailing slash; accept either.
        if (!signed(request, [url, `${url}/`], {})) {
          deps.log?.("rejected an unsigned websocket");
          return reply.code(403).send("Forbidden");
        }
      },
    },
    (socket) => {
      const call = new RelayCall(deps, socket, {
        accountSid,
        claim,
        dial,
        silenceMs: config.voice.silenceMs,
        maxSeconds: config.voice.maxSeconds,
      });
      socket.on("message", (data) => call.receive(data.toString()));
      socket.on("close", () => void call.disconnected());
      socket.on("error", () => void call.disconnected());
    },
  );

  return app;
}
