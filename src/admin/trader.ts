/** Registers a phone number as a trader: npm run trader -- --phone 0803... --name "Aisha Stores" [--pin 4821] */
import { parseArgs } from "node:util";
import { hashPin } from "../agent/pin.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { issueWebCode } from "../web/auth.js";
import { maskPhone, normalisePhone } from "../domain/phone.js";

const { values } = parseArgs({
  options: {
    phone: { type: "string" },
    name: { type: "string" },
    pin: { type: "string" },
    "web-code": { type: "boolean", default: false },
  },
});
const phone = normalisePhone(values.phone ?? "");
if (!phone || (!values.name?.trim() && !values["web-code"])) {
  throw new Error('Usage: npm run trader -- --phone +234... (--name "Shop name" [--pin 1234] | --web-code)');
}
if (values.pin !== undefined && !/^\d{4,8}$/.test(values.pin)) throw new Error("A PIN is 4 to 8 digits");

const db = createDb(loadConfig().databaseUrl);
if (values.name?.trim()) {
  const data = {
    name: values.name.trim(),
    ...(values.pin ? { pinHash: hashPin(values.pin), pinFailures: 0, pinLockedUntil: null } : {}),
  };
  await db.trader.upsert({ where: { phone }, create: { phone, ...data }, update: data });
  console.log(`Registered ${data.name} on ${maskPhone(phone)}${values.pin ? " with a PIN" : ""}.`);
}
if (values["web-code"]) {
  const trader = await db.trader.findUniqueOrThrow({ where: { phone } });
  console.log(`Web code (works once, for ten minutes): ${await issueWebCode(db, trader.id, new Date())}`);
}
await db.$disconnect();
