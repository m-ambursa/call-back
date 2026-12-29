/** The web page on its own, on this machine only: handy next to the simulator. */
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { registerWeb } from "./routes.js";

const db = createDb(loadConfig().databaseUrl);
const app = Fastify({ bodyLimit: 4 * 1024 });
await registerWeb(app, {
  db,
  secret: process.env.SESSION_SECRET || randomBytes(32).toString("hex"),
  clock: () => new Date(),
  secure: false,
});
const port = Number(process.env.WEB_PORT || 3001);
await app.listen({ port, host: "127.0.0.1" });
console.log(`CallBook web page: http://localhost:${port}`);
