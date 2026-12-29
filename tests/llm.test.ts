/** Checks the exact request we send, against a fake HTTP layer. */
import Anthropic from "@anthropic-ai/sdk";
import { expect, it } from "vitest";
import { anthropicProvider } from "../src/llm/anthropic.js";
import { TOOLS } from "../src/agent/tools.js";
import { maskLine } from "../src/logger.js";

it("sends Haiku 5.5 a valid request and replays its blocks unchanged", async () => {
  const content = [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "tool_use", id: "toolu_1", name: "list_debts", input: {} },
  ];
  const bodies: any[] = [];
  const client = new Anthropic({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return Response.json({
        id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5",
        content, stop_reason: "tool_use", stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  const llm = anthropicProvider({ model: "claude-haiku-5-5", client });

  const first = await llm.complete({ system: "s", tools: TOOLS, messages: [{ role: "user", text: "who owes me" }] });
  expect(first.toolCalls).toEqual([{ id: "toolu_1", name: "list_debts", input: {} }]);
  await llm.complete({
    system: "s",
    tools: TOOLS,
    messages: [
      { role: "user", text: "who owes me" },
      { role: "assistant", text: "", raw: first.raw },
      { role: "tool", results: [{ id: "toolu_1", content: "Answered." }] },
    ],
  });

  expect(bodies[0]).toMatchObject({ model: "claude-haiku-5-5", output_config: { effort: "low" } });
  for (const absent of ["temperature", "top_p", "top_k", "thinking", "fallbacks"]) {
    expect(bodies[0]).not.toHaveProperty(absent);
  }
  expect(bodies[0].tools.map((t: { name: string }) => t.name)).toEqual([
    "record_sale", "record_debt", "record_payment", "list_debts", "make_reminder_call",
  ]);
  expect(bodies[1].messages[1].content).toEqual(content);
});

it("masks phone numbers in logs", () => {
  expect(maskLine("dialling +2348031234567 failed")).toBe("dialling +234•••••4567 failed");
});
