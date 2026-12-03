import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "./paths.js";

export type ProviderId = "local" | "openrouter";

export interface AppConfig {
  /** Which brain the crew talks to. */
  provider: ProviderId;
  openrouter: {
    apiKey: string;
    /** Any OpenRouter / OpenAI-compatible model id. */
    model: string;
    /** Base URL — defaults to OpenRouter, swappable for other compatible APIs. */
    baseUrl: string;
  };
  /** Custom workspace dir; defaults to ~/.localcrew/workspace. */
  workspaceDir?: string;
}

export const DEFAULT_CONFIG: AppConfig = {
  provider: "local",
  openrouter: {
    apiKey: "",
    model: "google/gemma-3-27b-it",
    baseUrl: "https://openrouter.ai/api/v1",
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
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        openrouter: { ...DEFAULT_CONFIG.openrouter, ...raw.openrouter },
      };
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
