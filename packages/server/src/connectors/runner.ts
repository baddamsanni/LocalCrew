import type { ChatMessage } from "../engine.js";
import { AGENT_SYSTEM } from "../orchestrator/prompts.js";
import type { LLMProvider } from "../providers/types.js";
import { parseToolCalls, stripToolMarkers, type ToolCall, type ToolResult } from "./localMac.js";

export interface ConnectorTurnOptions {
  provider: LLMProvider;
  history: ChatMessage[];
  /** Rolling summary of compacted older turns — merged into the system prompt. */
  contextNote?: string;
  prompt: string;
  /** When set, the agent may emit <<tool:…>> markers to call sandboxed tools. */
  tools?: {
    execute(call: ToolCall): Promise<ToolResult>;
    describeForPrompt(): string;
  };
  /** Persist each assistant turn (visible text, markers stripped). */
  recordAssistant?: (text: string) => void;
  maxRounds?: number;
  /** Aborts generation immediately. */
  signal?: AbortSignal;
}

/**
 * Runs an agent turn for a connector (e.g. Telegram). When Local Mac tools are
 * active, assistant `<<tool:name {…}>>` markers are executed and results fed
 * back in, looping until the model answers cleanly or rounds run out.
 */
export async function runConnectorTurn(opts: ConnectorTurnOptions): Promise<string> {
  const max = opts.maxRounds ?? 4;
  const systemPrompt =
    AGENT_SYSTEM + (opts.tools ? opts.tools.describeForPrompt() : "") + (opts.contextNote ? `\n\n${opts.contextNote}` : "");
  const messages: ChatMessage[] = [...opts.history, { role: "user", content: opts.prompt }];
  const replies: string[] = [];

  for (let round = 0; round < max; round++) {
    const text = await opts.provider.generateTurn({ systemPrompt, messages, maxTokens: 2048, signal: opts.signal });
    const visible = stripToolMarkers(text);
    if (visible) {
      replies.push(visible);
      opts.recordAssistant?.(visible);
    }

    const calls = opts.tools ? parseToolCalls(text) : [];
    if (calls.length === 0) break;

    const results: string[] = [];
    for (const call of calls) {
      const r = await opts.tools!.execute(call);
      results.push(`<tool_result name="${call.name}">${r.ok ? r.result : `ERROR: ${r.error}`}</tool_result>`);
    }
    messages.push({ role: "assistant", content: text });
    messages.push({ role: "user", content: `Tool results:\n${results.join("\n")}\n\nContinue — answer the user or call another tool.` });
  }

  return replies.join("\n\n");
}
