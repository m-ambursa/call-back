import twilio from "twilio";
import { loadServerConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { anthropicProvider } from "../llm/anthropic.js";
import { log } from "../logger.js";
import { buildApp } from "./app.js";

const config = loadServerConfig();
const db = createDb(config.databaseUrl);
const app = await buildApp(
  {
    db,
    llm: anthropicProvider({ model: config.model }),
    limits: config.limits,
    clock: () => new Date(),
    log,
  },
  config,
  twilio(config.twilio.accountSid, config.twilio.authToken).calls,
);

await app.listen({ port: config.port, host: "0.0.0.0" });
if (!config.twilio.phoneNumber) log("TWILIO_PHONE_NUMBER is not set: reminder calls are off");
log(`listening on port ${config.port}; Twilio voice webhook: ${config.twilio.publicUrl}/twilio/voice`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => db.$disconnect()));
}
