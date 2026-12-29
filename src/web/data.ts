/** Everything the page shows, for one trader, already formatted. Totals are computed here. */
import type { Db } from "../db/client.js";
import { fromUtc, lagosClock, speakDate } from "../domain/dates.js";
import { listDebtors } from "../domain/ledger.js";
import { formatNaira, sumKobo } from "../domain/money.js";

const OUTCOMES = {
  PROMISED: "Promised to pay",
  DISPUTED: "Disputed",
  NO_ANSWER: "No answer",
  OPTED_OUT: "Asked us to stop",
  WRONG_PERSON: "Wrong person",
  UNCLEAR: "No clear answer",
  FAILED: "Could not call",
};

const money = (kobo: bigint) => formatNaira(kobo).replace(/^(minus )?([\d,]+) naira(.*)$/, (_, minus, naira, rest) =>
  `${minus ? "−" : ""}₦${naira}${rest ? `.${rest.match(/\d+/)![0].padStart(2, "0")}` : ""}`);
const shortDate = (date: string) => speakDate(date).replace(/^\w+ /, "");

export async function ledgerData(db: Db, traderId: string, now: Date) {
  const today = lagosClock(now).date;
  // Lagos is an hour ahead of UTC all year.
  const startOfDay = new Date(`${today}T00:00:00+01:00`);
  const [trader, debtors, entries, todays, calls] = await Promise.all([
    db.trader.findUniqueOrThrow({ where: { id: traderId }, select: { name: true } }),
    listDebtors(db, traderId),
    db.ledgerEntry.findMany({
      where: { traderId },
      include: { customer: true, reversal: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    db.ledgerEntry.findMany({
      where: { traderId, createdAt: { gte: startOfDay }, reversal: null, type: { in: ["SALE", "PAYMENT"] } },
      select: { type: true, amountKobo: true },
    }),
    db.reminderCall.findMany({
      where: { traderId },
      include: { customer: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
  ]);
  const todayTotal = (type: "SALE" | "PAYMENT") =>
    sumKobo(todays.filter((e) => e.type === type).map((e) => (e.amountKobo < 0n ? -e.amountKobo : e.amountKobo)));

  return {
    shop: trader.name,
    totals: {
      owed: money(sumKobo(debtors.map((d) => d.owedKobo))),
      sales: money(todayTotal("SALE")),
      received: money(todayTotal("PAYMENT")),
    },
    debtors: debtors.map((d) => ({
      name: d.label ? `${d.name}, ${d.label}` : d.name,
      owes: money(d.owedKobo),
      due: d.dueDate ? shortDate(d.dueDate) : "",
      overdue: d.dueDate !== null && d.dueDate < today,
      promise: d.promise && d.promise.date >= today ? `${money(d.promise.amountKobo)} on ${shortDate(d.promise.date)}` : "",
    })),
    entries: entries.map((e) => ({
      date: shortDate(lagosClock(e.createdAt).date),
      type: e.type.charAt(0) + e.type.slice(1).toLowerCase(),
      who: e.customer?.name ?? "",
      item: e.type === "PAYMENT" ? "" : e.quantity && e.quantity > 1 ? `${e.quantity} × ${e.item}` : e.item,
      amount: money(e.amountKobo),
      reversed: e.reversal !== null,
    })),
    calls: calls.map((c) => ({
      date: shortDate(lagosClock(c.createdAt).date),
      name: c.customer.name,
      result: c.outcome ? OUTCOMES[c.outcome] : "In progress",
      promise:
        c.promisedKobo && c.promisedDate ? `${money(c.promisedKobo)} on ${shortDate(fromUtc(c.promisedDate))}` : "",
    })),
  };
}
