import type { ModelSettings } from "../config.js";
import type { Engine } from "../engine.js";
import { getModelById } from "../models.config.js";
import type { LLMProvider, TurnOptions } from "./types.js";

/** Provider backed by the single .gguf model loaded in RAM via node-llama-cpp. */
export class LocalEngineProvider implements LLMProvider {
  readonly id = "local" as const;
  readonly label = "Local model";

  constructor(
    private engine: Engine,
    private activeModelId: () => string | undefined,
    private settings: () => ModelSettings = () => ({}),
    private nameFor: (id: string) => string = (id) => id,
  ) {}

  get modelName(): string {
    const id = this.activeModelId();
    return id ? (getModelById(id)?.name ?? this.nameFor(id)) : "none loaded";
  }

  isReady(): boolean {
    return this.engine.isReady;
  }

  readyHint(): string | undefined {
    return this.engine.isReady ? undefined : "Load a downloaded model first (top bar → model switcher).";
  }

  generateTurn(opts: TurnOptions): Promise<string> {
    const s = this.settings();
    return this.engine.runAgentTurn({
      systemPrompt: opts.systemPrompt,
      messages: opts.messages,
      jsonSchema: opts.jsonSchema,
      onToken: opts.onToken,
      signal: opts.signal,
      // User sliders override orchestrator defaults when set.
      maxTokens: s.maxTokens ?? opts.maxTokens,
      contextSize: s.contextSize,
      temperature: s.temperature,
      compactAt: s.compactAt,
      onFinish: opts.onFinish,
    });
  }
}
