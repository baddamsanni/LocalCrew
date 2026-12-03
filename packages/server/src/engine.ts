import type { GbnfJsonSchema } from "node-llama-cpp";
import { emitEvent } from "./events.js";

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

    const context = await this.model.createContext({ contextSize: 4096 });
    try {
      const session = new LlamaChatSession({
        contextSequence: context.getSequence(),
        systemPrompt: opts.systemPrompt,
      });

      const grammar = opts.jsonSchema
        ? await this.llama.createGrammarForJsonSchema(
            opts.jsonSchema as unknown as Parameters<
              import("node-llama-cpp").Llama["createGrammarForJsonSchema"]
            >[0],
          )
        : undefined;

      const transcript = opts.messages
        .map((m) => `${m.role === "user" ? "User" : m.role === "system" ? "System" : "Assistant"}: ${m.content}`)
        .join("\n\n");

      return await session.prompt(transcript, {
        grammar,
        maxTokens: opts.maxTokens,
        onTextChunk: (chunk) => opts.onToken?.(chunk),
      });
    } finally {
      await context.dispose();
    }
  }
}
