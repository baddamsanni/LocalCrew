export type GpuBackend = "metal" | "cuda" | "vulkan" | "cpu";

export interface HardwareInfo {
  platform: string;
  osLabel: string;
  arch: string;
  cpuModel: string;
  isAppleSilicon: boolean;
  totalRamGb: number;
  freeRamGb: number;
  gpuBackend: GpuBackend;
  gpuSource: "node-llama-cpp" | "heuristic";
}

export interface ModelCard {
  id: string;
  name: string;
  paramsB: number;
  quantization: string;
  sizeBytes: number;
  fileName: string;
  url: string;
  minRamGb: number;
  description: string;
  recommended: boolean;
  allowed: boolean;
  downloaded: boolean;
  path?: string;
  downloading: boolean;
  active: boolean;
}

export interface ModelSelection {
  recommendedId: string;
  allowedIds: string[];
  reason: string;
}

export interface HardwareResponse extends HardwareInfo {
  selection: ModelSelection;
  cards: ModelCard[];
}

export type TaskStatus = "queued" | "running" | "waiting" | "done" | "failed";

export interface Task {
  id: number;
  title: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

export type AgentKind = "coordinator" | "strategist" | "builder" | "system";
export type CrewAgent = Exclude<AgentKind, "system">;

export interface AgentMessage {
  id: number;
  taskId: number | null;
  agent: AgentKind;
  content: string;
  createdAt: string;
}

export interface ChatSessionMeta {
  id: string;
  title: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface SessionMessage {
  role: "user" | "assistant";
  agent?: AgentKind;
  content: string;
  ts: string;
}

export interface ChatSession extends ChatSessionMeta {
  messages: SessionMessage[];
}

export interface NoteMeta {
  file: string;
  title: string;
  date: string;
  agents: string[];
  model: string;
  sessionId: string;
  tags: string[];
  excerpt: string;
}

export interface Note extends NoteMeta {
  content: string;
}

export type ProviderId = "local" | "openrouter";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  modelName: string;
  ready: boolean;
  readyHint?: string;
  active: boolean;
}

export interface AppSettings {
  workspaceDir: string;
  provider: ProviderId;
  openrouter: {
    hasKey: boolean;
    keyPreview: string;
    model: string;
    baseUrl: string;
  };
}

export type EngineStatus = "idle" | "preparing" | "loading" | "ready" | "error";

export interface DownloadProgress {
  modelId: string;
  percent: number;
  bytesPerSecond: number;
  downloadedBytes: number;
  totalBytes: number;
}

/** Global-bus SSE events. */
export type ServerEvent =
  | { type: "download:progress"; modelId: string; downloadedBytes: number; totalBytes: number; percent: number; bytesPerSecond: number }
  | { type: "download:done"; modelId: string; path: string }
  | { type: "download:error"; modelId: string; error: string }
  | { type: "engine:status"; status: EngineStatus; modelId?: string; detail?: string }
  | { type: "agent:message"; message: AgentMessage }
  | { type: "task:updated"; task: Task }
  | { type: "chat:saved"; session: ChatSessionMeta }
  | { type: "chat:deleted"; sessionId: string }
  | { type: "note:created"; note: NoteMeta }
  | { type: "provider:updated"; providers: ProviderInfo[] };

/** Run-scoped events streamed by POST /api/chat/stream. */
export type CrewEvent =
  | { type: "run:started"; runId: string; sessionId: string; taskId: number }
  | { type: "agent:status"; runId: string; agent: CrewAgent; status: "thinking" | "writing" | "done" }
  | { type: "agent:token"; runId: string; agent: CrewAgent; text: string }
  | { type: "agent:handoff"; runId: string; from: CrewAgent; to: CrewAgent; summary: string; items?: string[] }
  | { type: "run:done"; runId: string; sessionId: string; outcome: "completed" | "clarify" | "error"; noteFile?: string; error?: string };

/** Items rendered in the chat feed (live run + persisted history). */
export type FeedItem =
  | { kind: "user"; text: string; ts: string }
  | { kind: "agent"; agent: AgentKind; text: string; status: "thinking" | "writing" | "done"; persisted?: boolean; ts: string }
  | { kind: "handoff"; from: CrewAgent; to: CrewAgent; summary: string; items?: string[]; ts: string };
