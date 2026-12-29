/**
 * A keyword matcher standing in for the model, so the simulator can be tried without an
 * API key. It only understands phrasings like the ones in demo/. It is not the product.
 */
import type { Completion, LlmProvider, Message, ToolCall } from "./provider.js";

let counter = 0;
const call = (name: string, input: Record<string, unknown>): Completion => ({
  text: "",
  toolCalls: [{ id: `offline_${++counter}`, name, input }],
});
const say = (text: string): Completion => ({ text, toolCalls: [] });

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const WHEN = /\b(today|next tomorrow|tomorrow|(?:on |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|next week|month end|in \w+ (?:days?|weeks?))\b/i;

function amountIn(text: string): number | undefined {
  const match = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(k\b|thousand|million)?\s*(?=naira|$|[.,;!?])|(\d[\d,]*)\s*(k\b|thousand|million)/i);
  if (!match) return undefined;
  const number = Number((match[1] ?? match[3])!.replace(/,/g, ""));
  const unit = (match[2] ?? match[4] ?? "").toLowerCase();
  return number * (unit === "million" ? 1_000_000 : unit ? 1000 : 1);
}

function lastWrite(messages: Message[]): ToolCall | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role === "assistant" && message.toolCalls?.length) return message.toolCalls[0];
  }
  return undefined;
}

function debtorReply(text: string): Completion {
  if (/disagree|not correct|that's wrong/i.test(text)) return call("report_outcome", { outcome: "disputed" });
  const date = text.match(WHEN)?.[1];
  const share = /\bhalf\b/i.test(text) ? "half" : /\b(all|everything|full)\b/i.test(text) ? "full" : undefined;
  const amount = amountIn(text);
  if (date || share || amount) {
    return call("report_outcome", { outcome: "promise", share: share ?? "exact", amount_naira: amount, date });
  }
  return say("No problem. When do you think you can pay, and how much?");
}

function traderReply(text: string, messages: Message[]): Completion {
  const previous = lastWrite(messages.slice(0, -1));
  const phone = text.match(/(\+?\d[\d ]{9,})/)?.[1];
  if (previous?.name === "make_reminder_call" && phone) {
    return call(previous.name, { ...(previous.input as object), phone });
  }
  if (/who.*ow(e|ing)|my debts/i.test(text)) return call("list_debts", {});

  const remind = text.match(/\b(?:[Cc]all|[Rr]emind)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)?)/);
  if (remind) return call("make_reminder_call", { customer_name: remind[1] });

  const paid = text.match(/^([A-Z][a-z]+(?: [A-Z][a-z]+)?) (?:has )?paid/);
  if (paid) return call("record_payment", { customer_name: paid[1], amount_naira: amountIn(text) });

  const goods = text.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+((?:bags?|cartons?|crates?|tins?|baskets?)(?: of)? [a-z]+)/i);
  const quantity = goods ? (NUMBERS[goods[1]!.toLowerCase()] ?? Number(goods[1])) : undefined;
  const rest = goods ? text.replace(goods[0], "") : text;
  const debtor = text.match(/^([A-Z][a-z]+(?: [A-Z][a-z]+)?) (?:took|collected|bought|owes)/);
  if (debtor && /credit|owe|pay/i.test(text)) {
    return call("record_debt", {
      customer_name: debtor[1],
      item: goods?.[2] ?? "goods",
      quantity,
      amount_naira: amountIn(rest),
      due_date: text.match(WHEN)?.[1] ?? "",
    });
  }
  if (/\bsold\b/i.test(text)) {
    return call("record_sale", { item: goods?.[2] ?? "goods", quantity, amount_naira: amountIn(rest) });
  }

  // A correction ("no, it's 150,000") or an answer to "which one?" reuses the last request.
  if (previous && previous.name !== "list_debts") {
    const input = { ...(previous.input as Record<string, unknown>) };
    const amount = amountIn(text);
    if (amount) return call(previous.name, { ...input, amount_naira: amount });
    const full = text.match(/\b([A-Z][a-z]+ [A-Z][a-z]+)\b/);
    if (full) return call(previous.name, { ...input, customer_name: full[1] });
  }
  return say("Sorry, please say that again.");
}

export const offlineProvider: LlmProvider = {
  async complete({ tools, messages }) {
    const last = messages[messages.length - 1]!;
    if (last.role === "tool") {
      return say(last.results.some((r) => r.isError) ? "Sorry, please tell me that again in full." : "Okay.");
    }
    const text = last.role === "user" ? last.text.replace(/^\(.*?\)\s*/, "") : "";
    return tools[0]?.name === "report_outcome" ? debtorReply(text) : traderReply(text, messages);
  },
};
