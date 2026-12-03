import type { AppConfig, ConfigStore, ProviderId } from "../config.js";
import type { Engine } from "../engine.js";
import { LocalEngineProvider } from "./local.js";
import { OpenRouterProvider } from "./openrouter.js";
import type { LLMProvider } from "./types.js";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  modelName: string;
  ready: boolean;
  readyHint?: string;
  active: boolean;
}

/** Owns both providers and which one the crew currently talks to. */
export class ProviderManager {
  private local: LocalEngineProvider;
  private openrouter: OpenRouterProvider;

  constructor(
    private config: ConfigStore,
    engine: Engine,
    activeModelId: () => string | undefined,
  ) {
    this.local = new LocalEngineProvider(engine, activeModelId);
    this.openrouter = new OpenRouterProvider(config.get().openrouter);
  }

  private cfg(): AppConfig {
    return this.config.get();
  }

  /** Refresh the OpenRouter provider after config changes. */
  private syncOpenRouter(): void {
    this.openrouter = new OpenRouterProvider(this.cfg().openrouter);
  }

  activeId(): ProviderId {
    return this.cfg().provider;
  }

  /** The provider the crew should use right now. */
  active(): LLMProvider {
    return this.activeId() === "openrouter" ? this.openrouter : this.local;
  }

  setActive(id: ProviderId): ProviderInfo[] {
    this.config.update({ provider: id });
    return this.list();
  }

  configureOpenRouter(patch: Partial<AppConfig["openrouter"]>): void {
    this.config.update({ openrouter: { ...this.cfg().openrouter, ...patch } });
    this.syncOpenRouter();
  }

  list(): ProviderInfo[] {
    const active = this.activeId();
    const info = (p: LLMProvider): ProviderInfo => ({
      id: p.id,
      label: p.label,
      modelName: p.modelName,
      ready: p.isReady(),
      readyHint: p.readyHint(),
      active: p.id === active,
    });
    return [info(this.local), info(this.openrouter)];
  }
}
