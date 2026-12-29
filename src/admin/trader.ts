/** Registers a phone number as a trader: npm run trader -- --phone 0803... --name "Aisha Stores" [--pin 4821] */
import { parseArgs } from "node:util";
import { hashPin } from "../agent/pin.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { maskPhone, normalisePhone } from "../domain/phone.js";

const { values } = parseArgs({
  options: { phone: { type: "string" }, name: { type: "string" }, pin: { type: "string" } },
});
const phone = normalisePhone(values.phone ?? "");
if (!phone || !values.name?.trim()) throw new Error('Usage: npm run trader -- --phone +234... --name "Shop name" [--pin 1234]');
if (values.pin !== undefined && !/^\d{4,8}$/.test(values.pin)) throw new Error("A PIN is 4 to 8 digits");

const db = createDb(loadConfig().databaseUrl);
const data = {
  name: values.name.trim(),
  ...(values.pin ? { pinHash: hashPin(values.pin), pinFailures: 0, pinLockedUntil: null } : {}),
};
await db.trader.upsert({ where: { phone }, create: { phone, ...data }, update: data });
console.log(`Registered ${data.name} on ${maskPhone(phone)}${values.pin ? " with a PIN" : ""}.`);
await db.$disconnect();
