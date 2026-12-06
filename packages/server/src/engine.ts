import os from "node:os";
import type { GbnfJsonSchema } from "node-llama-cpp";
import { emitEvent } from "./events.js";
import type { TurnFinishMeta } from "./stopWatchdog.js";

const GB = 1024 ** 3;

/** RAM-aware default context window: 32K on ≥24 GB, 16K on ≥16 GB, 8K below. */
export function defaultContextSize(): number {
  const gb = os.totalmem() / GB;
  return gb >= 24 ? 32768 : gb >= 16 ? 16384 : 8192;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AgentTurnOptions {
  /** Role prompt for this agent (Coordinator / Strategist / Builder). */
  systemPrompt: string;
  /** Conversation / handoff history for this turn. */
  messages: ChatMessage[];
  /** Optional JSON Schema — response is constrained via a llama.cpp grammar. */
  jsonSchema?: GbnfJsonSchema;
  /** Streaming callback for raw model output tokens. */
  onToken?: (text: string) => void;
  /** Soft cap on generated tokens. */
  maxTokens?: number;
  /** Context window for this turn (default: RAM-aware via defaultContextSize()). */
  contextSize?: number;
  /** Sampling temperature (default: llama.cpp default). */
  temperature?: number;
  /** Auto-trim oldest messages when the prompt exceeds this % of contextSize (default 80). */
  compactAt?: number;
  /** Aborts generation immediately — returns the text streamed so far. */
  signal?: AbortSignal;
  /** Receives exact generation finish metadata (stopReason) when the turn ends. */
  onFinish?: (meta: TurnFinishMeta) => void;
}

/**
 * Owns the single loaded .gguf model. All three agents share this instance and
 * differentiate themselves through `systemPrompt` + structured handoffs,
 * keeping total memory usage at one model's footprint.
 */
export class Engine {
  private llama?: import("node-llama-cpp").Llama;
  private model?: import("node-llama-cpp").LlamaModel;
  private loading?: Promise<void>;

  activeModelPath?: string;

  get isReady(): boolean {
    return this.model !== undefined;
  }

  /**
   * The loaded model's native trained context (n_ctx_train). Requests above
   * this extrapolate position embeddings — recall degrades and KV memory
   * balloons (observed: 5.7 GB → 10 GB at 264K on Gemma 4 12B).
   */
  get trainContextSize(): number | undefined {
    const n = this.model?.trainContextSize;
    return typeof n === "number" && n > 0 ? n : undefined;
  }

  /**
   * Loads a .gguf model, unloading any previously loaded one first.
   * The first call may download llama.cpp binaries (~platform specific).
   */
  async load(modelPath: string): Promise<void> {
    if (this.loading) await this.loading;
    if (this.activeModelPath === modelPath && this.model) return;

    const job = (async () => {
      emitEvent({ type: "engine:status", status: "preparing", detail: "Preparing llama.cpp backend…" });
      const { getLlama } = await import("node-llama-cpp");
      const llama = await getLlama({ gpu: "auto" });

      emitEvent({ type: "engine:status", status: "loading", detail: `Loading ${modelPath}…` });
      const model = await llama.loadModel({ modelPath });

      await this.unloadModelOnly();
      this.llama = llama;
      this.model = model;
      this.activeModelPath = modelPath;
      emitEvent({ type: "engine:status", status: "ready", detail: modelPath });
    })();

    this.loading = job;
    try {
      await job;
    } catch (err) {
      emitEvent({
        type: "engine:status",
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      this.loading = undefined;
    }
  }

  private async unloadModelOnly(): Promise<void> {
    try {
      await this.model?.dispose();
      await this.llama?.dispose();
    } finally {
      this.model = undefined;
      this.llama = undefined;
      this.activeModelPath = undefined;
    }
  }

  /** Hot-swap: unload current model (and llama backend) entirely. */
  async unload(): Promise<void> {
    if (this.loading) await this.loading;
    await this.unloadModelOnly();
    emitEvent({ type: "engine:status", status: "idle" });
  }

  /**
   * Runs one agent turn against the loaded model.
   * Returns the assistant's completion text (JSON when `jsonSchema` is set).
   */
  async runAgentTurn(opts: AgentTurnOptions): Promise<string> {
    if (!this.llama || !this.model) throw new Error("No model loaded");
    const { LlamaChatSession } = await import("node-llama-cpp");

    // Clamp to the model's trained context — never extrapolate past
    // n_ctx_train (default 128K when metadata is unavailable).
    const requested = opts.contextSize ?? defaultContextSize();
    const contextSize = Math.min(requested, this.trainContextSize ?? 131072);
    // Sliding-window guard: never send a transcript that would trigger
    // llama.cpp's context-shift compression — drop oldest turns first.
    const budgetTokens = Math.floor((contextSize * (opts.compactAt ?? 80)) / 100);
    const est = (s: string) => Math.ceil(s.length / 4);
    let budget = budgetTokens - est(opts.systemPrompt) - (opts.maxTokens ?? 512);
    if (budget < 256) budget = 256;

    const messages = [...opts.messages];
    const charsOf = () => messages.reduce((n, m) => n + m.content.length + 16, 0);
    while (messages.length > 1 && charsOf() / 4 > budget) messages.shift();
    // Last resort: a single oversized message — keep head + tail.
    if (messages.length === 1 && est(messages[0].content) > budget) {
      const keep = Math.floor(budget * 3.5);
      const half = Math.floor(keep / 2);
      messages[0] = {
        ...messages[0],
        content: `${messages[0].content.slice(0, half)}\n…[trimmed for context]…\n${messages[0].content.slice(-half)}`,
      };
    }

    const context = await this.model.createContext({ contextSize });
    try {
      const { Gemma4ChatWrapper } = await import("node-llama-cpp");
      const arch = String(this.model.architecture ?? "");
      const session = new LlamaChatSession({
        contextSequence: context.getSequence(),
        systemPrompt: opts.systemPrompt,
        // Gemma 4 spends its whole budget inside a <|channel>thought block when
        // reasoning is on — disable it so answers come straight through.
        ...(arch.startsWith("gemma4") ? { chatWrapper: new Gemma4ChatWrapper({ reasoning: false }) } : {}),
      });

      const grammar = opts.jsonSchema
        ? await this.llama.createGrammarForJsonSchema(
            opts.jsonSchema as unknown as Parameters<
              import("node-llama-cpp").Llama["createGrammarForJsonSchema"]
            >[0],
          )
        : undefined;

      const transcript = messages
        .map((m) => `${m.role === "user" ? "User" : m.role === "system" ? "System" : "Assistant"}: ${m.content}`)
        .join("\n\n");

      let streamed = "";
      try {
        const meta = await session.promptWithMeta(transcript, {
          grammar,
          maxTokens: opts.maxTokens,
          temperature: opts.temperature,
          signal: opts.signal,
          onTextChunk: (chunk) => {
            streamed += chunk;
            opts.onToken?.(chunk);
          },
        });
        const sr = meta.stopReason;
        opts.onFinish?.({
          finish:
            sr === "maxTokens"
              ? "maxTokens"
              : sr === "abort"
                ? "abort"
                : sr === "eogToken" || sr === "stopGenerationTrigger" || sr === "customStopTrigger"
                  ? "eog"
                  : "unknown",
          completionTokens: undefined,
        });
        return meta.responseText;
      } catch (e) {
        // Stop button / client disconnect — keep the partial completion.
        if (opts.signal?.aborted) {
          opts.onFinish?.({ finish: "abort" });
          return streamed;
        }
        opts.onFinish?.({ finish: "error", errorMessage: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    } finally {
      await context.dispose();
    }
  }
}
