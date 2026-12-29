/** A read-only view of one trader's ledger. Nothing here can change the books. */
import formbody from "@fastify/formbody";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { ledgerPage, loginPage, script, style } from "./assets.js";
import { readSession, redeemWebCode, SESSION_SECONDS, signSession } from "./auth.js";
import { ledgerData } from "./data.js";

export interface WebOptions {
  db: Db;
  secret: string;
  clock: () => Date;
  /** Send the cookie over https only. */
  secure: boolean;
}

const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export async function registerWeb(app: FastifyInstance, options: WebOptions): Promise<void> {
  const { db, secret, clock, secure } = options;
  if (!app.hasContentTypeParser("application/x-www-form-urlencoded")) await app.register(formbody);

  const cookie = (value: string, maxAge: number) =>
    `callbook=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  const traderOf = (request: FastifyRequest): string | null => {
    const token = request.headers.cookie?.match(/(?:^|;\s*)callbook=([^;]+)/)?.[1];
    return token ? readSession(token, secret, clock()) : null;
  };
  const send = (reply: FastifyReply, type: string, body: string, status = 200) =>
    reply.code(status).headers(HEADERS).type(type).send(body);
  const html = "text/html; charset=utf-8";

  app.get("/", async (request, reply) => send(reply, html, traderOf(request) ? ledgerPage : loginPage()));
  app.get("/style.css", async (_request, reply) => send(reply, "text/css; charset=utf-8", style));
  app.get("/app.js", async (_request, reply) => send(reply, "text/javascript; charset=utf-8", script));

  app.post("/login", async (request, reply) => {
    const { phone = "", code = "" } = (request.body ?? {}) as Record<string, string>;
    const traderId = await redeemWebCode(db, String(phone), String(code), clock());
    if (!traderId) {
      return send(reply, html, loginPage("That number and code don't match, or the code has expired."), 401);
    }
    reply.header("set-cookie", cookie(signSession(traderId, secret, clock()), SESSION_SECONDS));
    return reply.redirect("/", 303);
  });

  app.post("/logout", async (_request, reply) => {
    reply.header("set-cookie", cookie("", 0));
    return reply.redirect("/", 303);
  });

  app.get("/api/ledger", async (request, reply) => {
    const traderId = traderOf(request);
    if (!traderId) return reply.code(401).headers(HEADERS).send({ error: "sign in" });
    return reply.headers(HEADERS).send(await ledgerData(db, traderId, clock()));
  });
}
