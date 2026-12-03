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

export interface Task {
  id: number;
  title: string;
  status: "queued" | "running" | "done" | "failed";
  createdAt: string;
  updatedAt: string;
}

export type AgentKind = "coordinator" | "strategist" | "builder" | "system";

export interface AgentMessage {
  id: number;
  taskId: number | null;
  agent: AgentKind;
  content: string;
  createdAt: string;
}

export type EngineStatus = "idle" | "preparing" | "loading" | "ready" | "error";

export interface DownloadProgress {
  modelId: string;
  percent: number;
  bytesPerSecond: number;
  downloadedBytes: number;
  totalBytes: number;
}

export type ServerEvent =
  | { type: "download:progress"; modelId: string; downloadedBytes: number; totalBytes: number; percent: number; bytesPerSecond: number }
  | { type: "download:done"; modelId: string; path: string }
  | { type: "download:error"; modelId: string; error: string }
  | { type: "engine:status"; status: EngineStatus; modelId?: string; detail?: string }
  | { type: "agent:message"; message: AgentMessage }
  | { type: "task:updated"; task: Task };
