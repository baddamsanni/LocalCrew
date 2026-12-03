import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "./paths.js";

export type ProviderId = "local" | "openrouter";

/** Hosted OpenAI-compatible services selectable in the CREW BRAIN dropdown. */
export type CloudService = "openrouter" | "fireworks" | "openai" | "vertex" | "custom";

export const CLOUD_SERVICES: Record<CloudService, { label: string; baseUrl: string }> = {
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  fireworks: { label: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1" },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  vertex: {
    label: "Google Vertex / Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  custom: { label: "Custom", baseUrl: "" },
};

export interface AppConfig {
  /** Which brain the crew talks to. */
  provider: ProviderId;
  /** Hosted OpenAI-compatible provider config (internal id stays "openrouter"). */
  openrouter: {
    apiKey: string;
    /** Which hosted service — picks the default base URL. */
    service: CloudService;
    /** Active model id. */
    model: string;
    /** Base URL — defaults from `service`, swappable for custom endpoints. */
    baseUrl: string;
    /** User-saved model ids for the cloud brain (`+` in the dropdown). */
    models: string[];
  };
  /** Custom workspace dir; defaults to ~/.localcrew/workspace. */
  workspaceDir?: string;
}

export const DEFAULT_CONFIG: AppConfig = {
  provider: "local",
  openrouter: {
    apiKey: "",
    service: "openrouter",
    model: "google/gemma-3-27b-it",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["google/gemma-3-27b-it"],
  },
};

/** Read/write access to ~/.localcrew/config.json. */
export class ConfigStore {
  readonly path: string;
  private config: AppConfig;

  constructor(dir: string = HOME_DIR) {
    this.path = path.join(dir, "config.json");
    this.config = this.load();
  }

  private load(): AppConfig {
    try {
      const raw = JSON.parse(fs.readFileSync(this.path, "utf8")) as Partial<AppConfig>;
      const openrouter = { ...DEFAULT_CONFIG.openrouter, ...raw.openrouter };
      if (!Array.isArray(openrouter.models) || openrouter.models.length === 0) {
        openrouter.models = openrouter.model ? [openrouter.model] : [...DEFAULT_CONFIG.openrouter.models];
      }
      if (!(openrouter.service in CLOUD_SERVICES)) openrouter.service = "openrouter";
      return { ...DEFAULT_CONFIG, ...raw, openrouter };
    } catch {
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  get(): AppConfig {
    return this.config;
  }

  /** Shallow-merge a patch and persist. */
  update(patch: Partial<AppConfig>): AppConfig {
    this.config = {
      ...this.config,
      ...patch,
      openrouter: { ...this.config.openrouter, ...patch.openrouter },
    };
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.writeFileSync(this.path, JSON.stringify(this.config, null, 2));
    return this.config;
  }
}
