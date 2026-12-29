/** The only thing the agent knows about the model. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResult {
  id: string;
  content: string;
  isError?: boolean;
}

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  refused?: boolean;
  /** Provider's own content, replayed unchanged on the next request. */
  raw?: unknown;
}

export type Message =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls?: ToolCall[]; raw?: unknown }
  | { role: "tool"; results: ToolResult[] };

export interface LlmProvider {
  complete(request: { system: string; tools: ToolSpec[]; messages: Message[] }): Promise<Completion>;
}
