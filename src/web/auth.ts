/**
 * Web sign-in: phone number plus a one-time code heard on a call (or printed by the admin
 * script). The session is a signed cookie naming one trader.
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { hashPin, verifyPin } from "../agent/pin.js";
import type { Db } from "../db/client.js";
import { normalisePhone } from "../domain/phone.js";

const CODE_TTL_MS = 10 * 60_000;
const CODE_TRIES = 5;
export const SESSION_SECONDS = 12 * 3600;

export async function issueWebCode(db: Db, traderId: string, now: Date): Promise<string> {
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  await db.trader.update({
    where: { id: traderId },
    data: { webCodeHash: hashPin(code), webCodeExpires: new Date(now.getTime() + CODE_TTL_MS), webCodeFailures: 0 },
  });
  return code;
}

/** Returns the trader id, using up the code. Too many wrong guesses also use it up. */
export async function redeemWebCode(db: Db, phoneInput: string, code: string, now: Date): Promise<string | null> {
  const phone = normalisePhone(phoneInput);
  if (!phone) return null;
  const trader = await db.trader.findUnique({ where: { phone } });
  if (!trader?.webCodeHash || !trader.webCodeExpires || trader.webCodeExpires <= now) return null;

  // Count the attempt first, so parallel guesses cannot get extra tries.
  const { webCodeFailures } = await db.trader.update({
    where: { id: trader.id },
    data: { webCodeFailures: { increment: 1 } },
  });
  if (webCodeFailures > CODE_TRIES || !verifyPin(code.replace(/\D/g, ""), trader.webCodeHash)) return null;

  const used = await db.trader.updateMany({
    where: { id: trader.id, webCodeHash: trader.webCodeHash },
    data: { webCodeHash: null, webCodeExpires: null, webCodeFailures: 0 },
  });
  return used.count === 1 ? trader.id : null;
}

const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest("base64url");

export function signSession(traderId: string, secret: string, now: Date): string {
  const body = `${traderId}.${Math.floor(now.getTime() / 1000) + SESSION_SECONDS}`;
  return `${body}.${mac(body, secret)}`;
}

export function readSession(token: string, secret: string, now: Date): string | null {
  const [traderId, expires, signature] = token.split(".");
  if (!traderId || !expires || !signature) return null;
  const expected = Buffer.from(mac(`${traderId}.${expires}`, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return Number(expires) * 1000 > now.getTime() ? traderId : null;
}
