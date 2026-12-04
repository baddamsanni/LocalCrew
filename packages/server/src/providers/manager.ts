import { CLOUD_SERVICES, type AppConfig, type ConfigStore, type ProviderId } from "../config.js";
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
    modelNameFor?: (id: string) => string,
  ) {
    this.local = new LocalEngineProvider(
      engine,
      activeModelId,
      () => config.get().modelSettings?.[activeModelId() ?? ""] ?? {},
      modelNameFor,
    );
    this.openrouter = new OpenRouterProvider(config.get().openrouter, () =>
      config.get().modelSettings?.[config.get().openrouter.model] ?? {},
    );
  }

  private cfg(): AppConfig {
    return this.config.get();
  }

  /** Refresh the OpenRouter provider after config changes. */
  private syncOpenRouter(): void {
    this.openrouter = new OpenRouterProvider(this.cfg().openrouter, () =>
      this.cfg().modelSettings?.[this.cfg().openrouter.model] ?? {},
    );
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
    const prev = this.cfg().openrouter;
    const next = { ...prev, ...patch };
    // A service change picks up that service's default base URL unless the
    // caller (or the "custom" service) supplies one explicitly.
    if (patch.service && patch.service !== prev.service && patch.baseUrl === undefined) {
      next.baseUrl = CLOUD_SERVICES[patch.service].baseUrl || prev.baseUrl;
    }
    // Keep the saved-model list in sync with the active model.
    if (next.model && !next.models.includes(next.model)) next.models = [...next.models, next.model];
    this.config.update({ openrouter: next });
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
