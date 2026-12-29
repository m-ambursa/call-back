import { randomBytes } from "node:crypto";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyRequest } from "fastify";
import twilio from "twilio";
import type { Deps } from "../agent/session.js";
import type { ServerConfig } from "../config.js";
import { enrolDemoTrader } from "../db/demo.js";
import { listCustomers } from "../domain/ledger.js";
import { maskPhone, normalisePhone } from "../domain/phone.js";
import { RelayCall } from "./relay.js";

const TOKEN_TTL_MS = 2 * 60_000;

type AppConfig = Pick<ServerConfig, "twilio" | "voice" | "demo">;

export async function buildApp(deps: Deps, config: AppConfig) {
  const { accountSid, authToken, publicUrl } = config.twilio;
  const socketUrl = publicUrl.replace(/^https/, "wss");

  // A signature over the fixed socket URL never changes, so each call also gets a
  // one-time token. It also carries the caller's number from the signed webhook.
  const tokens = new Map<string, { callSid: string; phone: string; expires: number }>();
  const issue = (callSid: string, phone: string): string => {
    const now = Date.now();
    for (const [key, value] of tokens) if (value.expires < now) tokens.delete(key);
    const token = randomBytes(24).toString("base64url");
    tokens.set(token, { callSid, phone, expires: now + TOKEN_TTL_MS });
    return token;
  };
  const claim = (token: string, callSid: string): string | null => {
    const entry = tokens.get(token);
    tokens.delete(token);
    return entry && entry.callSid === callSid && entry.expires >= Date.now() ? entry.phone : null;
  };

  const signed = (request: FastifyRequest, urls: string[], params: Record<string, string>): boolean => {
    const signature = request.headers["x-twilio-signature"];
    return typeof signature === "string" && urls.some((url) => twilio.validateRequest(authToken, signature, url, params));
  };
  const signedPost = (request: FastifyRequest): boolean =>
    signed(request, [publicUrl + request.url], (request.body ?? {}) as Record<string, string>);

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });
  await app.register(formbody);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.get("/health", async () => ({ ok: true }));

  app.post("/twilio/voice", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { From = "", CallSid = "" } = request.body as Record<string, string>;
    const phone = normalisePhone(From);
    const response = new twilio.twiml.VoiceResponse();
    reply.type("text/xml");

    let trader = phone ? await deps.db.trader.findUnique({ where: { phone } }) : null;
    if (!trader && phone && config.demo.enrol) {
      if (await enrolDemoTrader(deps.db, phone, config.demo.maxTraders, deps.clock())) {
        deps.log?.(`enrolled demo caller ${maskPhone(phone)}`);
        trader = await deps.db.trader.findUnique({ where: { phone } });
      }
    }
    if (!trader || !phone) {
      response.say("This number is not registered with CallBook. Goodbye.");
      response.hangup();
      return response.toString();
    }

    // Customer names help speech recognition with Nigerian names.
    const names = (await listCustomers(deps.db, trader.id)).slice(-40).map((c) => c.name.replace(/,/g, " "));
    const relay = response.connect({ action: `${publicUrl}/twilio/connect-action` }).conversationRelay({
      url: `${socketUrl}/twilio/relay`,
      language: config.voice.language,
      ...(config.voice.voice ? { voice: config.voice.voice } : {}),
      interruptible: "any",
      dtmfDetection: true,
      elevenlabsTextNormalization: "on",
      hints: [...new Set(["naira", "credit", "who owes me", ...names])].join(", "),
    });
    relay.parameter({ name: "token", value: issue(CallSid, phone) });
    return response.toString();
  });

  app.post("/twilio/connect-action", async (request, reply) => {
    if (!signedPost(request)) return reply.code(403).send("Forbidden");
    const { SessionStatus, ErrorCode } = request.body as Record<string, string>;
    deps.log?.(`call finished: session ${SessionStatus ?? "unknown"}${ErrorCode ? `, error ${ErrorCode}` : ""}`);
    const response = new twilio.twiml.VoiceResponse();
    response.hangup();
    return reply.type("text/xml").send(response.toString());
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
