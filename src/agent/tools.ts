/**
 * The model's five tools. Running one never saves anything: it either answers from the
 * ledger or returns a pending action for code to read back and confirm.
 */
import { z } from "zod";
import type { Db } from "../db/client.js";
import { lagosClock, resolveDate, speakDate } from "../domain/dates.js";
import { type CustomerRef, type Debtor, listCustomers, listDebtors, balanceOf } from "../domain/ledger.js";
import { formatNaira, nairaToKobo, sumKobo } from "../domain/money.js";
import { matchByName, nameKey } from "../domain/names.js";
import type { Action } from "../domain/pending.js";
import { lastDigits, normalisePhone } from "../domain/phone.js";
import type { ToolSpec } from "../llm/provider.js";
import { checkReminder, REFUSALS, type ReminderLimits } from "../reminders/policy.js";

const who = {
  customer_name: { type: "string", description: "Customer's name as the caller said it" },
  customer_id: { type: "string", description: "Only an id returned by an earlier tool result" },
};
const naira = { type: "number", description: "Amount in naira, e.g. 160000 for '160k'" };
const goods = {
  item: { type: "string", description: "Goods without the number, e.g. 'bags of rice'" },
  quantity: { type: "integer", description: "How many, if said" },
  amount_naira: naira,
};

export const TOOLS: ToolSpec[] = [
  {
    name: "record_sale",
    description: "The caller sold goods that were paid for.",
    inputSchema: { type: "object", properties: goods, required: ["item", "amount_naira"] },
  },
  {
    name: "record_debt",
    description: "A customer took goods on credit and owes the caller.",
    inputSchema: {
      type: "object",
      properties: {
        ...who,
        ...goods,
        due_date: {
          type: "string",
          description: "The caller's own words, e.g. 'Friday', 'next tomorrow'. Do not convert. Ask if not said.",
        },
        phone: { type: "string", description: "Customer's phone number, only if said" },
        new_customer_label: {
          type: "string",
          description: "Only when this is a different person with a name already on file: a few words that tell them apart",
        },
      },
      required: ["customer_name", "item", "amount_naira", "due_date"],
    },
  },
  {
    name: "record_payment",
    description: "A customer has actually paid money against their debt. Not for promises to pay.",
    inputSchema: {
      type: "object",
      properties: { ...who, amount_naira: naira },
      required: ["customer_name", "amount_naira"],
    },
  },
  {
    name: "list_debts",
    description: "Who owes the caller, how much and when it is due. Give a name to ask about one person.",
    inputSchema: { type: "object", properties: who },
  },
  {
    name: "make_reminder_call",
    description: "Phone a customer to remind them about their debt.",
    inputSchema: {
      type: "object",
      properties: {
        ...who,
        phone: { type: "string", description: "Only if the caller gave a number. 'me' if they say to use their own." },
      },
      required: ["customer_name"],
    },
  },
];

const name = z.string().trim().min(1).max(60);
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? undefined);
const amount = z.coerce.number();
const inputs = {
  record_sale: z.object({
    item: z.string().trim().min(1).max(80),
    quantity: optional(z.coerce.number().int().positive().max(1_000_000)),
    amount_naira: amount,
  }),
  record_debt: z.object({
    customer_name: name,
    customer_id: optional(z.string()),
    item: z.string().trim().min(1).max(80),
    quantity: optional(z.coerce.number().int().positive().max(1_000_000)),
    amount_naira: amount,
    due_date: z.string(),
    phone: optional(z.string()),
    new_customer_label: optional(z.string().trim().min(1).max(60)),
  }),
  record_payment: z.object({ customer_name: name, customer_id: optional(z.string()), amount_naira: amount }),
  list_debts: z.object({ customer_name: optional(name), customer_id: optional(z.string()) }),
  make_reminder_call: z.object({
    customer_name: name,
    customer_id: optional(z.string()),
    phone: optional(z.string()),
  }),
};

export type Outcome =
  /** Read this back and wait for a yes. `mustHear` must be spoken before a yes counts. */
  | { kind: "confirm"; action: Action; readback: string; mustHear: string[] }
  /** Final words, written by code. */
  | { kind: "say"; text: string; detail?: string }
  /** Goes back to the model so it can ask the caller. */
  | { kind: "error"; message: string };

export interface ToolContext {
  db: Db;
  trader: { id: string; phone: string; demo: boolean };
  limits: ReminderLimits;
  now: Date;
  remindersEnabled: boolean;
}

const error = (message: string): Outcome => ({ kind: "error", message });
const amountSpoken = (kobo: bigint) => formatNaira(kobo);
const display = (c: { name: string; label: string }) => (c.label ? `${c.name}, ${c.label}` : c.name);

type Found = { id: string; name: string; label: string; phone: string | null };

/** One customer of this trader, or the words to ask which one. */
async function findCustomer(
  ctx: ToolContext,
  spoken: string,
  id: string | undefined,
): Promise<{ customer: Found } | { outcome: Outcome } | { none: true }> {
  const all = await listCustomers(ctx.db, ctx.trader.id);
  if (id) {
    const customer = all.find((c) => c.id === id);
    return customer ? { customer } : { outcome: error("Unknown customer_id. Use the name.") };
  }
  const matches = matchByName(spoken, all);
  if (matches.length === 0) return { none: true };
  if (matches.length === 1) return { customer: matches[0]! };

  const options = await Promise.all(
    matches.slice(0, 4).map(async (c) => ({ c, owed: await balanceOf(ctx.db, ctx.trader.id, c.id) })),
  );
  const described = options.map(
    ({ c, owed }) => `${display(c)}, who owes ${owed > 0n ? amountSpoken(owed) : "nothing"}`,
  );
  return {
    outcome: {
      kind: "say",
      text: `I have more than one ${spoken}: ${described.join("; or ")}. Which one do you mean?`,
      detail: `Ambiguous. Call again with one customer_id: ${options.map(({ c }, i) => `${c.id} = ${described[i]}`).join("; ")}`,
    },
  };
}

function describeDebt(d: Debtor, today: string): string {
  const due = !d.dueDate ? "" : `, ${d.dueDate < today ? "overdue since" : "due"} ${speakDate(d.dueDate)}`;
  return `${display(d)} ${amountSpoken(d.owedKobo)}${due}`;
}

function promiseNote(d: Debtor, today: string): string {
  if (!d.promise || d.promise.date < today) return "";
  return ` ${d.name} promised ${amountSpoken(d.promise.amountKobo)} on ${speakDate(d.promise.date)}.`;
}

async function answerDebts(ctx: ToolContext, spoken?: string, id?: string): Promise<Outcome> {
  const today = lagosClock(ctx.now).date;
  const debtors = await listDebtors(ctx.db, ctx.trader.id);
  const say = (text: string): Outcome => ({ kind: "say", text });

  if (spoken || id) {
    const wanted = id
      ? debtors.filter((d) => d.customerId === id)
      : matchByName(spoken!, debtors.map((d) => ({ ...d, nameKey: nameKey(d.name) })));
    if (wanted.length === 0) return say(`${spoken ?? "They"} has no debt with you right now.`);
    return say(
      `${wanted.map((d) => describeDebt(d, today).replace(display(d), `${display(d)} owes you`)).join("; ")}.` +
        wanted.map((d) => promiseNote(d, today)).join(""),
    );
  }

  if (debtors.length === 0) return say("Nobody owes you anything right now.");
  const [first] = debtors;
  if (debtors.length === 1) {
    const d = first!;
    return say(`${describeDebt(d, today).replace(display(d), `${display(d)} owes you`)}.${promiseNote(d, today)}`);
  }
  const total = sumKobo(debtors.map((d) => d.owedKobo));
  const top = debtors.slice(0, 3).map((d) => describeDebt(d, today));
  const more = debtors.length > 3 ? `; and ${debtors.length - 3} more` : "";
  return say(`${debtors.length} people owe you ${amountSpoken(total)} in total. ${top.join("; ")}${more}.`);
}

export async function runTool(ctx: ToolContext, tool: string, raw: unknown): Promise<Outcome> {
  const schema = inputs[tool as keyof typeof inputs];
  if (!schema) return error("No such tool.");
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return error(`Missing or bad fields: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);

  let kobo = 0n;
  if ("amount_naira" in parsed.data) {
    try {
      kobo = nairaToKobo(parsed.data.amount_naira);
    } catch {
      return error("That amount is not valid. Ask the caller for the amount again.");
    }
  }
  const today = lagosClock(ctx.now).date;

  switch (tool as keyof typeof inputs) {
    case "record_sale": {
      const input = parsed.data as z.infer<typeof inputs.record_sale>;
      const quantity = input.quantity ?? 1;
      const goodsSaid = input.quantity ? `${input.quantity} ${input.item}` : input.item;
      return {
        kind: "confirm",
        action: { kind: "SALE", item: input.item, quantity, amountKobo: String(kobo) },
        readback: `You sold ${goodsSaid} for ${amountSpoken(kobo)} today, ${speakDate(today)}. Should I save it?`,
        mustHear: [amountSpoken(kobo)],
      };
    }

    case "record_debt": {
      const input = parsed.data as z.infer<typeof inputs.record_debt>;
      const dueDate = resolveDate(input.due_date, ctx.now);
      if (!dueDate) return error("I could not work out that due date. Ask the caller which day.");
      const phone = input.phone ? normalisePhone(input.phone) : null;
      if (input.phone && !phone) return error("That phone number is not complete. Ask for it again.");

      let ref: CustomerRef;
      let customerName: string;
      let spokenName: string;
      const label = input.new_customer_label;
      const found =
        label && !input.customer_id ? { none: true as const } : await findCustomer(ctx, input.customer_name, input.customer_id);
      if ("outcome" in found) return found.outcome;
      if ("customer" in found) {
        ref = { id: found.customer.id };
        customerName = found.customer.name;
        spokenName = display(found.customer);
      } else {
        ref = { newName: input.customer_name, label };
        customerName = input.customer_name;
        spokenName = display({ name: input.customer_name, label: label ?? "" });
      }

      const goodsSaid = input.quantity ? `${input.quantity} ${input.item}` : input.item;
      const number = phone ? ` Their number ends ${lastDigits(phone)}.` : "";
      return {
        kind: "confirm",
        action: {
          kind: "DEBT",
          customer: ref,
          customerName,
          phone: phone ?? undefined,
          item: input.item,
          quantity: input.quantity,
          amountKobo: String(kobo),
          dueDate,
        },
        readback: `${spokenName} owes you ${amountSpoken(kobo)} for ${goodsSaid}, due ${speakDate(dueDate)}.${number} Should I save it?`,
        mustHear: [amountSpoken(kobo), speakDate(dueDate)],
      };
    }

    case "record_payment": {
      const input = parsed.data as z.infer<typeof inputs.record_payment>;
      const found = await findCustomer(ctx, input.customer_name, input.customer_id);
      if ("outcome" in found) return found.outcome;
      if ("none" in found) return { kind: "say", text: `I have no customer called ${input.customer_name}.` };
      const owed = await balanceOf(ctx.db, ctx.trader.id, found.customer.id);
      if (kobo > owed) {
        return {
          kind: "say",
          text: `${display(found.customer)} only owes ${amountSpoken(owed)}, so I can't record ${amountSpoken(kobo)}. How much did they pay?`,
        };
      }
      return {
        kind: "confirm",
        action: {
          kind: "PAYMENT",
          customerId: found.customer.id,
          customerName: found.customer.name,
          amountKobo: String(kobo),
        },
        readback: `${display(found.customer)} paid you ${amountSpoken(kobo)} today, ${speakDate(today)}, leaving ${amountSpoken(owed - kobo)}. Should I save it?`,
        mustHear: [amountSpoken(kobo)],
      };
    }

    case "list_debts": {
      const input = parsed.data as z.infer<typeof inputs.list_debts>;
      return answerDebts(ctx, input.customer_name, input.customer_id);
    }

    case "make_reminder_call": {
      if (!ctx.remindersEnabled) {
        return { kind: "say", text: "I can't place reminder calls from this line yet." };
      }
      const input = parsed.data as z.infer<typeof inputs.make_reminder_call>;
      const found = await findCustomer(ctx, input.customer_name, input.customer_id);
      if ("outcome" in found) return found.outcome;
      if ("none" in found) return { kind: "say", text: `I have no customer called ${input.customer_name}.` };
      const debtor = (await listDebtors(ctx.db, ctx.trader.id)).find((d) => d.customerId === found.customer.id);
      if (!debtor) return { kind: "say", text: `${display(found.customer)} doesn't owe you anything.` };
      const own = /^(me|mine|my (own )?(number|phone))$/i.test(input.phone ?? "");
      const phone = own ? ctx.trader.phone : input.phone ? normalisePhone(input.phone) : debtor.phone;
      if (!phone) return { kind: "say", text: `What is ${debtor.name}'s phone number?` };
      const refusal = await checkReminder(ctx.db, ctx.limits, ctx.trader, phone, ctx.now);
      if (refusal) return { kind: "say", text: REFUSALS[refusal] };

      const due = debtor.dueDate ? `, due ${speakDate(debtor.dueDate)}` : "";
      return {
        kind: "confirm",
        action: { kind: "REMINDER_CALL", customerId: debtor.customerId, customerName: debtor.name, phone },
        readback: `I'll call ${display(debtor)}, number ending ${lastDigits(phone)}, about ${amountSpoken(debtor.owedKobo)}${due}. Should I call now?`,
        mustHear: [amountSpoken(debtor.owedKobo)],
      };
    }
  }
}
