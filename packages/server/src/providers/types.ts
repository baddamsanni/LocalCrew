import type { GbnfJsonSchema } from "node-llama-cpp";
import type { ChatMessage } from "../engine.js";
import type { TurnFinishMeta } from "../stopWatchdog.js";

export interface TurnOptions {
  /** Role prompt for this agent. */
  systemPrompt: string;
  /** Conversation / handoff history for this turn. */
  messages: ChatMessage[];
  /** Optional JSON Schema constraining the response format. */
  jsonSchema?: GbnfJsonSchema;
  /** Streaming callback for raw output tokens. */
  onToken?: (text: string) => void;
  /** Streaming callback for model reasoning deltas (e.g. OpenRouter
   * `reasoning` fields) — routed to the Thinking drawer, never the chat. */
  onThink?: (delta: string) => void;
  /** Soft cap on generated tokens. */
  maxTokens?: number;
  /** Sampling temperature. */
  temperature?: number;
  /** Aborts generation immediately (Stop button / client disconnect). */
  signal?: AbortSignal;
  /** Reports exact finish metadata (stop reason, tokens) when generation ends —
   *  powers the universal stop-reason watchdog. */
  onFinish?: (meta: TurnFinishMeta) => void;
}

/** One interchangeable "brain" for the crew: local GGUF or remote API. */
export interface LLMProvider {
  id: "local" | "openrouter";
  /** Human-readable label shown in the top bar. */
  label: string;
  /** Short descriptor of the concrete model, e.g. "Gemma 3 12B" or "google/gemma-3-27b-it". */
  modelName: string;
  /** Whether this provider can run a turn right now. */
  isReady(): boolean;
  /** Why `isReady()` is false, for UI hints. */
  readyHint(): string | undefined;
  generateTurn(opts: TurnOptions): Promise<string>;
}
