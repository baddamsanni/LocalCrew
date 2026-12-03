import type {
  AgentMessage,
  HardwareResponse,
  ModelCard,
  ModelSelection,
  ServerEvent,
  Task,
} from "./types";

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

const post = <T>(path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(json<T>);

export const api = {
  hardware: () => fetch("/api/hardware").then(json<HardwareResponse>),
  models: () => fetch("/api/models").then(json<{ selection: ModelSelection; cards: ModelCard[] }>),
  downloadModel: (modelId: string) => post<{ ok: boolean }>("/api/models/download", { modelId }),
  switchModel: (modelId: string) => post<{ ok: boolean; active: string }>("/api/models/switch", { modelId }),
  unloadModel: () => post<{ ok: boolean }>("/api/models/unload", {}),
  tasks: () => fetch("/api/tasks").then(json<{ tasks: Task[] }>),
  messages: () => fetch("/api/messages").then(json<{ messages: AgentMessage[] }>),
  chat: (prompt: string, taskId?: number) => post<{ task: Task }>("/api/chat", { prompt, taskId }),
};

/** Subscribe to the server-sent event stream. Returns an unsubscribe fn. */
export function onServerEvent(cb: (evt: ServerEvent) => void): () => void {
  const es = new EventSource("/api/events");
  es.onmessage = (e) => {
    try {
      cb(JSON.parse(e.data as string) as ServerEvent);
    } catch {
      /* ignore malformed events */
    }
  };
  return () => es.close();
}

export function formatGb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond >= 1024 ** 3) return `${(bytesPerSecond / 1024 ** 3).toFixed(1)} GB/s`;
  if (bytesPerSecond >= 1024 ** 2) return `${(bytesPerSecond / 1024 ** 2).toFixed(0)} MB/s`;
  return `${(bytesPerSecond / 1024).toFixed(0)} KB/s`;
}
