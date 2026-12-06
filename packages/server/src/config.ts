import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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

/** Per-model inference tunables — contextSize/maxTokens/temperature/compactAt%. */
export interface ModelSettings {
  contextSize?: number;
  maxTokens?: number;
  temperature?: number;
  /** Auto-compact threshold as % of contextSize (default 80). */
  compactAt?: number;
}

export interface AppConfig {
  /** Which brain the crew talks to. */
  provider: ProviderId;
  /** Inference settings keyed by model id (or cloud model id string). */
  modelSettings: Record<string, ModelSettings>;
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
  /** User-registered external .gguf models (paths anywhere on disk). */
  customModels?: CustomModelEntry[];
  /** External MCP servers the crew can call as tools. */
  mcpServers?: McpServerConfig[];
  /** Sidebar connectors. */
  connectors: {
    telegram: {
      enabled: boolean;
      botToken: string;
      /** Paired Telegram chat — set after the /start + code handshake. */
      allowedChatId?: number;
      /** Resume offset for getUpdates polling. */
      lastUpdateId?: number;
      /** telegram chatId → localcrew session id. */
      sessions?: Record<string, string>;
    };
    localMac: {
      /** User intent — tools are also gated on the local brain at call time. */
      enabled: boolean;
      /** Sandboxed directories the local agent may touch. */
      allowedPaths: string[];
      /** Skip Approve/Deny cards for mutating local actions. */
      autoApprove?: boolean;
      /** "Allow remote handoff to local Devin" — gates send_to_local_devin. */
      devinHandoff?: boolean;
      /** Second Brain local index (FTS5 + embeddings over approved folders). */
      secondBrain?: boolean;
    };
    /** Remote Mobile MCP Bridge — inbound MCP endpoint + signed file links. */
    mobileBridge: {
      /** POST /mcp + GET /dl/* are only reachable while true. */
      enabled: boolean;
      /** Bearer token for MCP clients (lc_mcp_<rand>). Auto-generated. */
      apiToken: string;
      /** HMAC secret signing /dl/ links. Auto-generated. */
      linkSecret: string;
      /** Signed link TTL in seconds (default 900 = 15 min). */
      linkTtlSec: number;
      /** User-supplied public base URL (Tailscale Funnel / named tunnel). */
      publicUrl?: string;
      /** Spawn `cloudflared tunnel --url` for a trycloudflare quick tunnel. */
      useTunnel?: boolean;
      /** Cloudflare Tunnel Token for `cloudflared tunnel run --token`. */
      tunnelToken?: string;
    };
    webBrowser: {
      /** Live web reading — works on local AND cloud brains (no file access). */
      enabled: boolean;
      /** "auto" = fast fetch with Chrome fallback; "headless" = always render. */
      engine: "auto" | "headless";
      /** Optional Brave Search API key — unset ⇒ DuckDuckGo HTML (free). */
      searchApiKey?: string;
    };
  };
}

export interface McpServerConfig {
  /** Stable id, e.g. "mcp-a1b2c3d4". */
  id: string;
  name: string;
  transport: "stdio" | "http";
  /** stdio: executable + argv. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http: streamable-HTTP endpoint URL. */
  url?: string;
  enabled: boolean;
  /** Default ON for stdio: suspend all its tools on a cloud brain. */
  localOnly?: boolean;
}

export interface CustomModelEntry {
  /** Stable id, e.g. "custom-a1b2c3d4". */
  id: string;
  label: string;
  /** Absolute path — may live anywhere on disk, never copied. */
  path: string;
  sizeBytes: number;
  source: "custom";
}

export const DEFAULT_CONFIG: AppConfig = {
  provider: "local",
  modelSettings: {},
  customModels: [],
  openrouter: {
    apiKey: "",
    service: "openrouter",
    model: "google/gemma-3-27b-it",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["google/gemma-3-27b-it"],
  },
  connectors: {
    telegram: { enabled: false, botToken: "" },
    localMac: {
      enabled: false,
      allowedPaths: [
        path.join(os.homedir(), "Desktop"),
        path.join(os.homedir(), "Documents"),
        path.join(os.homedir(), "Downloads"),
        path.join(HOME_DIR, "workspace"),
      ],
    },
    mobileBridge: {
      enabled: false,
      apiToken: "",
      linkSecret: "",
      linkTtlSec: 900,
    },
    webBrowser: { enabled: false, engine: "auto" },
  },
};

/** Read/write access to ~/.localcrew/config.json. */
export class ConfigStore {
  readonly path: string;
  private config: AppConfig;

  constructor(dir: string = HOME_DIR) {
    this.path = path.join(dir, "config.json");
    this.config = this.load();
    // Persist auto-minted mobileBridge secrets once so the user's mobile
    // MCP config doesn't break on every restart.
    let saved: AppConfig | undefined;
    try {
      saved = JSON.parse(fs.readFileSync(this.path, "utf8")) as AppConfig;
    } catch {
      saved = undefined;
    }
    if (!saved?.connectors?.mobileBridge?.apiToken) {
      try {
        this.update({});
      } catch {
        /* read-only fs — secrets stay ephemeral */
      }
    }
  }

  private load(): AppConfig {
    try {
      const raw = JSON.parse(fs.readFileSync(this.path, "utf8")) as Partial<AppConfig>;
      const openrouter = { ...DEFAULT_CONFIG.openrouter, ...raw.openrouter };
      if (!Array.isArray(openrouter.models) || openrouter.models.length === 0) {
        openrouter.models = openrouter.model ? [openrouter.model] : [...DEFAULT_CONFIG.openrouter.models];
      }
      if (!(openrouter.service in CLOUD_SERVICES)) openrouter.service = "openrouter";
      const connectors = {
        telegram: { ...DEFAULT_CONFIG.connectors.telegram, ...raw.connectors?.telegram },
        localMac: { ...DEFAULT_CONFIG.connectors.localMac, ...raw.connectors?.localMac },
        mobileBridge: { ...DEFAULT_CONFIG.connectors.mobileBridge, ...raw.connectors?.mobileBridge },
        webBrowser: { ...DEFAULT_CONFIG.connectors.webBrowser, ...raw.connectors?.webBrowser },
      };
      if (connectors.webBrowser.engine !== "auto" && connectors.webBrowser.engine !== "headless") {
        connectors.webBrowser.engine = "auto";
      }
      // Auto-mint the MCP bearer token + link secret on first load.
      if (!connectors.mobileBridge.apiToken) {
        connectors.mobileBridge.apiToken = `lc_mcp_${crypto.randomBytes(24).toString("base64url")}`;
      }
      if (!connectors.mobileBridge.linkSecret) {
        connectors.mobileBridge.linkSecret = crypto.randomBytes(32).toString("base64url");
      }
      if (!(connectors.mobileBridge.linkTtlSec > 0)) connectors.mobileBridge.linkTtlSec = 900;
      if (!Array.isArray(connectors.localMac.allowedPaths) || connectors.localMac.allowedPaths.length === 0) {
        connectors.localMac.allowedPaths = [...DEFAULT_CONFIG.connectors.localMac.allowedPaths];
      }
      const customModels = Array.isArray(raw.customModels) ? raw.customModels : [];
      const mcpServers = Array.isArray(raw.mcpServers) ? raw.mcpServers : [];
      return { ...DEFAULT_CONFIG, ...raw, openrouter, connectors, customModels, mcpServers };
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
      connectors: {
        telegram: { ...this.config.connectors.telegram, ...patch.connectors?.telegram },
        localMac: { ...this.config.connectors.localMac, ...patch.connectors?.localMac },
        mobileBridge: { ...this.config.connectors.mobileBridge, ...patch.connectors?.mobileBridge },
        webBrowser: { ...this.config.connectors.webBrowser, ...patch.connectors?.webBrowser },
      },
    };
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.writeFileSync(this.path, JSON.stringify(this.config, null, 2));
    return this.config;
  }
}
