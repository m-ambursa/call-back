/** Gives an unknown caller their own ledger with made-up customers, for demos. */
import { addDays, lagosClock } from "../domain/dates.js";
import { ensureCustomer, postDebt } from "../domain/ledger.js";
import { nairaToKobo } from "../domain/money.js";
import type { Db } from "./client.js";

export const DEMO_NAME = "Demo Stores";

export async function enrolDemoTrader(db: Db, phone: string, maxTraders: number, now: Date): Promise<boolean> {
  if ((await db.trader.count({ where: { demo: true } })) >= maxTraders) return false;
  const today = lagosClock(now).date;
  await db.$transaction(async (tx) => {
    const trader = await tx.trader.create({ data: { name: DEMO_NAME, phone, demo: true } });
    for (const [name, naira, days] of [
      ["Ada Okafor", 15_000, 3],
      ["Tunde Bello", 42_000, 10],
    ] as const) {
      const customer = await ensureCustomer(tx, trader.id, { newName: name });
      await postDebt(tx, trader.id, customer.id, {
        item: "provisions",
        amountKobo: nairaToKobo(naira),
        dueDate: addDays(today, days),
      });
    }
  });
  return true;
}
