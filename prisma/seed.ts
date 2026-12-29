/** Made-up data only: the repository is public. */
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { addDays, lagosClock } from "../src/domain/dates.js";
import { ensureCustomer, postDebt } from "../src/domain/ledger.js";
import { nairaToKobo } from "../src/domain/money.js";

const db = createDb(loadConfig().databaseUrl);
const today = lagosClock(new Date()).date;

// An empty ledger for the walkthrough.
await db.trader.upsert({
  where: { phone: "+2348000000001" },
  create: { name: "Aisha Stores", phone: "+2348000000001" },
  update: {},
});

// A second trader with two customers called Musa.
const other = await db.trader.upsert({
  where: { phone: "+2348000000002" },
  create: { name: "Chidi Provisions", phone: "+2348000000002" },
  update: {},
});

if ((await db.ledgerEntry.count({ where: { traderId: other.id } })) === 0) {
  await db.$transaction(async (tx) => {
    for (const [name, phone, naira, days] of [
      ["Musa Bello", "+2348000000101", 12_500, 3],
      ["Musa Ibrahim", "+2348000000102", 8_000, 10],
    ] as const) {
      const customer = await ensureCustomer(tx, other.id, { newName: name }, phone);
      await postDebt(tx, other.id, customer.id, {
        item: "provisions",
        amountKobo: nairaToKobo(naira),
        dueDate: addDays(today, days),
      });
    }
  });
}

console.log("Seeded two demo traders.");
await db.$disconnect();
