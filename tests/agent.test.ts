import { describe, expect, it } from "vitest";
import { hashPin } from "../src/agent/pin.js";
import { type Deps, TraderSession } from "../src/agent/session.js";
import { listDebtors } from "../src/domain/ledger.js";
import { ReminderSession } from "../src/reminders/session.js";
import { db, limitsFor, newTrader, NOW, randomPhone, scriptedLlm } from "./helpers.js";

const { tool } = scriptedLlm();
const rice = (amount = 160_000, name = "Musa", extra: Record<string, unknown> = {}) =>
  tool("record_debt", {
    customer_name: name,
    item: "bags of rice",
    quantity: 2,
    amount_naira: amount,
    due_date: "Friday",
    ...extra,
  });

async function call(steps: Parameters<typeof scriptedLlm>, options: { now?: Date; allow?: string[] } = {}) {
  const trader = await newTrader("Aisha Stores");
  const model = scriptedLlm(...steps);
  let now = options.now ?? NOW;
  const deps: Deps = { db, llm: model.llm, limits: limitsFor(...(options.allow ?? [])), clock: () => now };
  const { session } = (await TraderSession.start(deps, trader.phone))!;
  const owed = async () => (await listDebtors(db, trader.id)).map((d) => d.owedKobo);
  const saved = () => db.ledgerEntry.count({ where: { traderId: trader.id } });
  const calls = () => db.reminderCall.findMany({ where: { traderId: trader.id } });
  return { trader, session, deps, model, owed, saved, calls, at: (d: Date) => (now = d) };
}

describe("saving needs a clear yes", () => {
  it("reads back name, amount and full date, then saves on yes without asking the model", async () => {
    const t = await call([rice()]);
    const readback = await t.session.hear("Musa took two bags of rice, 160,000, he'll pay Friday");
    expect(readback.say).toContain("Musa owes you 160,000 naira");
    expect(readback.say).toContain("Friday 1 January 2027");
    expect(await t.saved()).toBe(0);

    expect((await t.session.hear("yes")).say).toMatch(/^Saved/);
    expect(await t.owed()).toEqual([16_000_000n]);
    expect(t.model.requests).toHaveLength(1);
  });

  it("saves only the corrected amount", async () => {
    const t = await call([rice(116_000), rice(160_000)]);
    await t.session.hear("Musa took rice");
    expect((await t.session.hear("no, it's 160,000")).say).toContain("160,000 naira");
    await t.session.hear("yes");
    expect(await t.owed()).toEqual([16_000_000n]);
  });

  it("cancels a read-back the caller disputes, even if the model only chats", async () => {
    const t = await call([rice(), { text: "What should the amount be?", toolCalls: [] }, { text: "Sorry?", toolCalls: [] }]);
    await t.session.hear("Musa took rice");
    await t.session.hear("that amount is off");
    await t.session.hear("yes");
    expect(await t.saved()).toBe(0);
  });

  it("saves nothing when the caller says no", async () => {
    const t = await call([rice()]);
    await t.session.hear("Musa took rice");
    expect((await t.session.hear("no")).say).toContain("haven't saved");
    expect(await t.saved()).toBe(0);
  });

  it("saves nothing when the call drops before confirmation", async () => {
    const t = await call([rice()]);
    await t.session.hear("Musa took rice");
    await t.session.hangUp();
    expect(await t.saved()).toBe(0);
    const rows = await db.pendingAction.findMany({ where: { traderId: t.trader.id } });
    expect(rows.map((r) => r.status)).toEqual(["CANCELLED"]);
  });

  it("does not count a yes if the caller spoke over the amount", async () => {
    const t = await call([rice()]);
    await t.session.hear("Musa took rice");
    t.session.interrupted("Musa owes you");
    expect((await t.session.hear("yes")).say).toContain("160,000 naira");
    expect(await t.saved()).toBe(0);
    await t.session.hear("yes");
    expect(await t.saved()).toBe(1);
  });

  it("reprompts on silence, then hangs up without saving", async () => {
    const t = await call([rice()]);
    await t.session.hear("Musa took rice");
    expect((await t.session.silence()).say).toContain("Are you still there?");
    expect((await t.session.silence()).end).toBe(true);
    await t.session.hear("yes").catch(() => undefined);
    expect(await t.saved()).toBe(0);
  });

  it("recovers from a model failure and keeps a valid history", async () => {
    const t = await call([new Error("timeout"), rice()]);
    expect((await t.session.hear("Musa took rice")).say).toContain("nothing was saved");
    await t.session.hear("Musa took rice");
    expect(t.model.requests[1]!.messages).toHaveLength(1);
  });

  it("lets the model ask when a tool input is bad", async () => {
    const t = await call([rice(-5), { text: "**How much** was it?", toolCalls: [] }]);
    expect((await t.session.hear("Musa took rice")).say).toBe("How much was it?");
  });
});

describe("customers", () => {
  it("asks which one when two share a name", async () => {
    const t = await call([
      rice(100, "Musa Bello"),
      rice(200, "Musa Ibrahim", { new_customer_label: "from Mile 12" }),
      tool("record_payment", { customer_name: "Musa", amount_naira: 50 }),
    ]);
    for (const line of ["one", "two"]) {
      await t.session.hear(line);
      await t.session.hear("yes");
    }
    const asked = await t.session.hear("Musa paid 50");
    expect(asked.say).toContain("Which one do you mean?");
    expect(asked.say).toContain("Musa Bello");
    expect(asked.say).toContain("Musa Ibrahim");
    expect(await t.saved()).toBe(2);
  });

  it("cannot reach another trader's customer, even with its id", async () => {
    const other = await call([rice()]);
    await other.session.hear("Musa took rice");
    await other.session.hear("yes");
    const theirs = (await listDebtors(db, other.trader.id))[0]!.customerId;

    const t = await call([
      tool("record_payment", { customer_name: "Musa", customer_id: theirs, amount_naira: 100 }),
      { text: "I don't have that customer.", toolCalls: [] },
      tool("list_debts", { customer_name: "Musa" }),
    ]);
    await t.session.hear("Musa paid 100");
    expect((await t.session.hear("what does Musa owe")).say).toBe("Musa has no debt with you right now.");
    expect(await other.owed()).toEqual([16_000_000n]);
    expect(await t.saved()).toBe(0);
  });

  it("identifies the trader by number and checks the PIN", async () => {
    const t = await call([]);
    expect(await TraderSession.start(t.deps, randomPhone())).toBeNull();

    await db.trader.update({ where: { id: t.trader.id }, data: { pinHash: hashPin("4821") } });
    const { session } = (await TraderSession.start(t.deps, t.trader.phone))!;
    expect((await session.hear("who owes me")).say).toContain("not right");
    expect((await session.hear("four eight two one")).say).toContain("Thank you");
    expect(t.model.requests).toHaveLength(0);
  });
});

describe("reminder calls", () => {
  const promise = tool("report_outcome", { outcome: "promise", share: "half", date: "today" });

  async function placed(debtorSteps: Parameters<typeof scriptedLlm>) {
    const phone = randomPhone();
    const t = await call(
      [rice(160_000, "Musa", { phone }), tool("make_reminder_call", { customer_name: "Musa" }), ...debtorSteps],
      { allow: [phone] },
    );
    await t.session.hear("Musa took rice");
    await t.session.hear("yes");
    const asked = await t.session.hear("call Musa");
    expect(asked.say).toContain("160,000 naira, due Friday 1 January 2027. Should I call now?");
    expect(await t.calls()).toHaveLength(0);
    const { dial } = await t.session.hear("yes");
    const reminder = await ReminderSession.start(t.deps, dial!.reminderCallId);
    return { ...t, phone, greeting: reminder.turn.say, debtor: reminder.session };
  }

  it("saves a promise of half and leaves the balance unchanged", async () => {
    const t = await placed([promise, tool("list_debts", {})]);
    expect(t.greeting).toContain("automated assistant calling for Aisha Stores");
    expect(t.greeting).not.toContain("160,000");

    expect((await t.debtor.hear("yes, speaking")).say).toContain("160,000 naira");
    expect((await t.debtor.hear("I'll pay half today")).say).toContain("80,000 naira today, Tuesday 29 December 2026");
    expect((await t.calls())[0]!.outcome).toBeNull();
    expect((await t.debtor.hear("yes")).end).toBe(true);

    expect((await t.calls())[0]).toMatchObject({ outcome: "PROMISED", promisedKobo: 8_000_000n });
    expect(await t.owed()).toEqual([16_000_000n]);
    expect(await t.saved()).toBe(1);
    expect((await t.session.hear("who owes me")).say).toContain("promised 80,000 naira");
  });

  it("never mentions the debt to the wrong person", async () => {
    const t = await placed([]);
    const turn = await t.debtor.hear("no, wrong number");
    expect(turn.say).not.toContain("naira");
    expect((await t.calls())[0]!.outcome).toBe("WRONG_PERSON");
  });

  it("honours don't call me again, and will not call that number again", async () => {
    const t = await placed([tool("make_reminder_call", { customer_name: "Musa" })]);
    expect((await t.debtor.hear("please don't call me again")).end).toBe(true);
    expect((await t.calls())[0]!.outcome).toBe("OPTED_OUT");
    expect((await t.session.hear("call Musa")).say).toContain("asked not to be called");
  });

  it.each([
    ["DISPUTED", "I already paid that money"],
    ["UNCLEAR", null],
  ])("records %s", async (outcome, said) => {
    const t = await placed([promise]);
    await t.debtor.hear("yes");
    if (said) await t.debtor.hear(said);
    else {
      await t.debtor.hear("half today");
      await t.debtor.hangUp(); // dropped before confirming the promise
    }
    expect((await t.calls())[0]).toMatchObject({ outcome, promisedKobo: null });
    expect(await t.owed()).toEqual([16_000_000n]);
  });

  it("does not count a yes spoken over the promised amount", async () => {
    const t = await placed([promise]);
    await t.debtor.hear("yes");
    await t.debtor.hear("half today");
    t.debtor.interrupted("So you'll pay");
    expect((await t.debtor.hear("yes")).say).toContain("80,000 naira");
    expect((await t.calls())[0]!.outcome).toBeNull();
    await t.debtor.hear("yes");
    expect((await t.calls())[0]!.outcome).toBe("PROMISED");
  });

  it("does not treat every mention of calling as an opt-out", async () => {
    const t = await placed([{ text: "Thank you. When will that be?", toolCalls: [] }]);
    await t.debtor.hear("yes");
    expect((await t.debtor.hear("I will stop by and call you")).end).toBeUndefined();
    expect((await t.calls())[0]!.outcome).toBeNull();
  });

  it("records no answer", async () => {
    const t = await placed([]);
    await t.debtor.noAnswer();
    expect((await t.calls())[0]!.outcome).toBe("NO_ANSWER");
  });

  it("does not pass on a threat from the model", async () => {
    const t = await placed([{ text: "Pay now or we will call the police.", toolCalls: [] }]);
    await t.debtor.hear("yes");
    expect((await t.debtor.hear("I don't have it")).say).toBe("When do you think you can pay?");
  });

  it.each([
    ["outside 9am to 6pm", new Date("2026-12-29T18:00:00+01:00"), true, "between 9am and 6pm"],
    ["a number not on the list", NOW, false, "can't call that number"],
  ])("refuses %s", async (_name, now, allowed, message) => {
    const phone = randomPhone();
    const t = await call(
      [rice(100, "Musa", { phone }), tool("make_reminder_call", { customer_name: "Musa" })],
      { now, allow: allowed ? [phone] : [] },
    );
    await t.session.hear("Musa took rice");
    await t.session.hear("yes");
    expect((await t.session.hear("call Musa")).say).toContain(message);
    expect(await t.calls()).toHaveLength(0);
  });

  it("checks the hours again when the yes arrives", async () => {
    const phone = randomPhone();
    const t = await call(
      [rice(100, "Musa", { phone }), tool("make_reminder_call", { customer_name: "Musa" })],
      { now: new Date("2026-12-29T17:58:00+01:00"), allow: [phone] },
    );
    await t.session.hear("Musa took rice");
    await t.session.hear("yes");
    await t.session.hear("call Musa");
    t.at(new Date("2026-12-29T18:01:00+01:00"));
    const turn = await t.session.hear("yes");
    expect(turn.dial).toBeUndefined();
    expect(await t.calls()).toHaveLength(0);
  });
});
