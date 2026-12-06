import { EventEmitter } from "node:events";
import type { BoardSnapshot } from "./builder/boardDb.js";

/** Events streamed to the web UI over SSE (`GET /api/events`). */
export type ServerEvent =
  | { type: "download:progress"; modelId: string; downloadedBytes: number; totalBytes: number; percent: number; bytesPerSecond: number }
  | { type: "download:done"; modelId: string; path: string }
  | { type: "download:error"; modelId: string; error: string }
  | { type: "engine:status"; status: "idle" | "preparing" | "loading" | "ready" | "error"; modelId?: string; detail?: string }
  | { type: "agent:message"; message: AgentMessagePayload }
  | { type: "task:updated"; task: TaskPayload }
  | { type: "chat:saved"; session: ChatSessionMetaPayload }
  | { type: "chat:deleted"; sessionId: string }
  | { type: "note:created"; note: NoteMetaPayload }
  | { type: "provider:updated"; providers: ProviderInfoPayload[] }
  | { type: "approval:resolved"; approvalId: string; approved: boolean }
  | { type: "connector:updated"; connectors: ConnectorStatePayload }
  | { type: "builder:update"; missionId: string; board: BoardSnapshot };

export interface ConnectorStatePayload {
  telegram: {
    enabled: boolean;
    running: boolean;
    hasToken: boolean;
    paired: boolean;
    chatId?: number;
    pairingCode?: string;
  };
  localMac: {
    /** User's toggle intent. */
    enabled: boolean;
    /** Actually usable right now (enabled && local brain active). */
    active: boolean;
    /** Locked because a cloud brain is active. */
    locked: boolean;
    allowedPaths: string[];
    /** Skip Approve/Deny cards for mutating local actions. */
    autoApprove: boolean;
    /** "Allow remote handoff to local Devin" — gates send_to_local_devin. */
    devinHandoff: boolean;
    /** Second Brain index status row (files/chunks/indexing state). */
    secondBrain: {
      enabled: boolean;
      indexing: boolean;
      files: number;
      chunks: number;
      lastIndexedAt?: string;
      embedder: "ready" | "fts-only" | "loading";
    };
  };
  mobileBridge: {
    enabled: boolean;
    /** Locked because a cloud brain is active — file/devin tools suspended. */
    locked: boolean;
    /** Bearer token for the local UI's "Copy MCP JSON Config" (never sent elsewhere). */
    apiToken: string;
    /** Base URL MCP clients should use — tunnel when up, else localhost. */
    mcpUrl: string;
    /** Public tunnel URL once cloudflared reports it. */
    publicUrl?: string;
    tunnelRunning: boolean;
    tunnelError?: string;
    tunnelMode: "cloudflared" | "custom" | "none";
    linkTtlSec: number;
  };
  webBrowser: {
    enabled: boolean;
    engine: "auto" | "headless";
    /** Whether a Brave Search API key is configured (key never leaves the server). */
    hasSearchApiKey: boolean;
  };
  mcp: {
    servers: Array<{
      id: string;
      name: string;
      transport: "stdio" | "http";
      enabled: boolean;
      localOnly: boolean;
      connected: boolean;
      error?: string;
      toolCount: number;
    }>;
  };
}

export interface AgentMessagePayload {
  id: number;
  /** Unique id of the persisted workspace chat message (same turn, other table). */
  messageId?: string;
  taskId: number | null;
  /** Chat session this message belongs to — lets clients ignore other sessions' events. */
  sessionId?: string;
  agent: "assistant" | "builder" | "coordinator" | "strategist" | "system";
  content: string;
  createdAt: string;
}

/** Wire copies of workspace/provider records (avoid import cycles). */
export interface ChatSessionMetaPayload {
  id: string;
  title: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface NoteMetaPayload {
  file: string;
  title: string;
  date: string;
  agents: string[];
  model: string;
  sessionId: string;
  tags: string[];
  excerpt: string;
}

export interface ProviderInfoPayload {
  id: "local" | "openrouter";
  label: string;
  modelName: string;
  ready: boolean;
  readyHint?: string;
  active: boolean;
}

export interface TaskPayload {
  id: number;
  title: string;
  status: "queued" | "running" | "waiting" | "done" | "failed";
  createdAt: string;
  updatedAt: string;
}

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function emitEvent(event: ServerEvent): void {
  bus.emit("event", event);
}

export function onEvent(listener: (event: ServerEvent) => void): () => void {
  bus.on("event", listener);
  return () => bus.off("event", listener);
}
