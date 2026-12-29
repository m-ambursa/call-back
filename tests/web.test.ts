import Fastify from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { TraderSession, type Deps } from "../src/agent/session.js";
import { commitPending, createPending } from "../src/domain/pending.js";
import { issueWebCode, readSession, signSession } from "../src/web/auth.js";
import { registerWeb } from "../src/web/routes.js";
import { db, limitsFor, newSession, newTrader, NOW, scriptedLlm } from "./helpers.js";

const app = Fastify();
let now = NOW;
beforeAll(() => registerWeb(app, { db, secret: "s".repeat(32), clock: () => now, secure: true }));

const login = (phone: string, code: string) =>
  app.inject({
    method: "POST",
    url: "/login",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ phone, code }).toString(),
  });
const ledger = (cookie?: string) =>
  app.inject({ url: "/api/ledger", headers: cookie ? { cookie } : {} });

async function shopWithDebt(customer: string) {
  const trader = await newTrader(`${customer} Shop`);
  const owner = { traderId: trader.id, sessionId: newSession() };
  const id = await createPending(
    db,
    owner,
    {
      kind: "DEBT",
      customer: { newName: customer },
      customerName: customer,
      item: "rice",
      amountKobo: "16000000",
      dueDate: "2027-01-01",
    },
    NOW,
  );
  await commitPending(db, owner, id, NOW, limitsFor());
  return trader;
}

describe("web page", () => {
  it("shows nothing without a session", async () => {
    expect((await ledger()).statusCode).toBe(401);
    expect((await ledger("callbook=forged.999999999999.sig")).statusCode).toBe(401);
    expect((await app.inject({ url: "/" })).body).toContain("Sign in");
  });

  it("signs a trader in once per code and shows only their ledger", async () => {
    const mine = await shopWithDebt("Musa");
    await shopWithDebt("Ngozi");
    const code = await issueWebCode(db, mine.id, now);

    const res = await login(mine.phone, code);
    expect(res.statusCode).toBe(303);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict.*Secure/);
    expect((await login(mine.phone, code)).statusCode).toBe(401);

    const data = (await ledger(cookie.split(";")[0])).json();
    expect(data.totals.owed).toBe("₦160,000");
    expect(data.debtors).toEqual([expect.objectContaining({ name: "Musa", owes: "₦160,000" })]);
    expect(JSON.stringify(data)).not.toContain("Ngozi");
    expect(JSON.stringify(data)).not.toContain(mine.phone);
  });

  it("burns the code after five wrong guesses", async () => {
    const trader = await newTrader();
    const code = await issueWebCode(db, trader.id, now);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await login(trader.phone, wrong);
    expect((await login(trader.phone, code)).statusCode).toBe(401);
  });

  it("expires codes and sessions", async () => {
    const trader = await newTrader();
    const code = await issueWebCode(db, trader.id, now);
    now = new Date(NOW.getTime() + 11 * 60_000);
    expect((await login(trader.phone, code)).statusCode).toBe(401);
    now = NOW;
    const token = signSession(trader.id, "k", NOW);
    expect(readSession(token, "k", NOW)).toBe(trader.id);
    expect(readSession(token, "other", NOW)).toBeNull();
    expect(readSession(token, "k", new Date(NOW.getTime() + 13 * 3_600_000))).toBeNull();
  });

  it("reads out a code when the trader presses star, without telling the model", async () => {
    const trader = await newTrader();
    const model = scriptedLlm();
    const deps: Deps = { db, llm: model.llm, limits: limitsFor(), clock: () => NOW };
    const { session } = (await TraderSession.start(deps, trader.phone))!;
    const code = (await session.hear("*")).say.match(/is (\d(?: \d){5})/)![1]!.replace(/ /g, "");
    expect((await login(trader.phone, code)).statusCode).toBe(303);
    expect(model.requests).toHaveLength(0);
  });
});
