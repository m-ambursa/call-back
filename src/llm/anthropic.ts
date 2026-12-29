import Anthropic from "@anthropic-ai/sdk";
import type { Completion, LlmProvider, Message } from "./provider.js";

export function toApiMessage(message: Message): Anthropic.MessageParam {
  if (message.role === "user") return { role: "user", content: message.text };
  if (message.role === "tool") {
    return {
      role: "user",
      content: message.results.map((r) => ({
        type: "tool_result",
        tool_use_id: r.id,
        content: r.content,
        ...(r.isError ? { is_error: true } : {}),
      })),
    };
  }
  // Model turns go back exactly as they came, thinking blocks included.
  const raw = message.raw as Anthropic.ContentBlockParam[] | undefined;
  if (raw?.length) return { role: "assistant", content: raw };
  // The API rejects an empty turn in the middle of a conversation.
  return { role: "assistant", content: message.text || "(no reply)" };
}

export function anthropicProvider(options: { model: string; client?: Anthropic }): LlmProvider {
  // A caller is waiting on the line, so fail fast rather than retry for minutes.
  const client = options.client ?? new Anthropic({ timeout: 12_000, maxRetries: 1 });

  return {
    async complete({ system, tools, messages }): Promise<Completion> {
      const response = await client.messages.create({
        model: options.model,
        max_tokens: 4000,
        output_config: { effort: "low" },
        system,
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        })),
        messages: messages.map(toApiMessage),
      });

      if (response.stop_reason === "refusal") return { text: "", toolCalls: [], refused: true };
      if (response.stop_reason !== "end_turn" && response.stop_reason !== "tool_use") {
        throw new Error(`model stopped early: ${response.stop_reason}`);
      }

      let text = "";
      const toolCalls: Completion["toolCalls"] = [];
      for (const block of response.content) {
        if (block.type === "text") text += block.text;
        if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
      }
      return { text: text.trim(), toolCalls, raw: response.content };
    },
  };
}
