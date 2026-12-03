import { EventEmitter } from "node:events";

/** Events streamed to the web UI over SSE (`GET /api/events`). */
export type ServerEvent =
  | { type: "download:progress"; modelId: string; downloadedBytes: number; totalBytes: number; percent: number; bytesPerSecond: number }
  | { type: "download:done"; modelId: string; path: string }
  | { type: "download:error"; modelId: string; error: string }
  | { type: "engine:status"; status: "idle" | "preparing" | "loading" | "ready" | "error"; modelId?: string; detail?: string }
  | { type: "agent:message"; message: AgentMessagePayload }
  | { type: "task:updated"; task: TaskPayload };

export interface AgentMessagePayload {
  id: number;
  taskId: number | null;
  agent: "coordinator" | "strategist" | "builder" | "system";
  content: string;
  createdAt: string;
}

export interface TaskPayload {
  id: number;
  title: string;
  status: "queued" | "running" | "done" | "failed";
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
