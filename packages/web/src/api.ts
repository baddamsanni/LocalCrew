import type {
  AgentMessage,
  AppSettings,
  ChatSession,
  ChatSessionMeta,
  ConnectorState,
  CrewEvent,
  HardwareResponse,
  ModelCard,
  ModelSelection,
  Note,
  NoteMeta,
  ProviderId,
  ProviderInfo,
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
  hardwareStats: () => fetch("/api/hardware/stats").then(json<import("./types").HardwareStats>),
  models: () => fetch("/api/models").then(json<{ selection: ModelSelection; cards: ModelCard[] }>),
  modelSettings: () => fetch("/api/models/settings").then(json<{ settings: Record<string, import("./types").ModelSettings> }>),
  registerLocalModel: (body: { path?: string; url?: string; label?: string }) =>
    post<{ ok: boolean; id?: string; already?: boolean; started?: boolean }>("/api/models/local/register", body),
  removeLocalModel: (id: string) =>
    fetch(`/api/models/local/${id}`, { method: "DELETE" }).then(json<{ ok: boolean }>),
  pickGguf: () => post<{ ok: boolean; path: string }>("/api/system/pick-gguf", {}),
  saveModelSettings: (modelId: string, patch: import("./types").ModelSettings) =>
    post<{ ok: boolean; settings: import("./types").ModelSettings }>("/api/models/settings", { modelId, ...patch }),
  contextUsage: (sessionId: string) => fetch(`/api/context/${sessionId}`).then(json<import("./types").ContextUsage>),
  compactContext: (sessionId: string) =>
    post<{ ok: boolean; summarized: boolean; usage: import("./types").ContextUsage }>(`/api/context/${sessionId}/compact`, {}),
  downloadModel: (modelId: string) => post<{ ok: boolean }>("/api/models/download", { modelId }),
  switchModel: (modelId: string, force?: boolean) =>
    post<{ ok: boolean; active: string }>("/api/models/switch", { modelId, force }),
  unloadModel: () => post<{ ok: boolean }>("/api/models/unload", {}),

  providers: () => fetch("/api/provider").then(json<{ active: ProviderId; providers: ProviderInfo[] }>),
  setProvider: (id: ProviderId) => post<{ ok: boolean; active: ProviderId; providers: ProviderInfo[] }>("/api/provider", { id }),

  settings: () => fetch("/api/settings").then(json<AppSettings>),
  saveSettings: (body: {
    openrouterApiKey?: string;
    openrouterModel?: string;
    openrouterModelAdd?: string;
    openrouterBaseUrl?: string;
    openrouterService?: string;
    openrouterModels?: string[];
    workspaceDir?: string;
  }) => post<{ ok: boolean }>("/api/settings", body),

  chats: () => fetch("/api/chats").then(json<{ sessions: ChatSessionMeta[] }>),
  chat: (id: string) => fetch(`/api/chats/${id}`).then(json<{ session: ChatSession }>),
  deleteChat: (id: string) => fetch(`/api/chats/${id}`, { method: "DELETE" }).then(json<{ ok: boolean }>),

  notes: (query: { q?: string; tag?: string; date?: string }) => {
    const params = new URLSearchParams(
      Object.fromEntries(Object.entries(query).filter(([, v]) => v)) as Record<string, string>,
    );
    return fetch(`/api/notes?${params}`).then(json<{ notes: NoteMeta[]; tags: string[]; dir: string }>);
  },
  note: (file: string) => fetch(`/api/notes/${encodeURIComponent(file)}`).then(json<{ note: Note }>),
  revealWorkspace: () => post<{ ok: boolean; dir: string }>("/api/workspace/reveal", {}),

  connectors: () => fetch("/api/connectors").then(json<ConnectorState>),
  setTelegram: (body: { action?: "connect" | "disconnect"; botToken?: string; allowedChatId?: number | null }) =>
    post<{ ok: boolean }>("/api/connectors/telegram", body),
  setLocalMac: (body: { enabled?: boolean; allowedPaths?: string[]; autoApprove?: boolean; devinHandoff?: boolean; secondBrain?: boolean }) =>
    post<{ ok: boolean }>("/api/connectors/localmac", body),
  ragStatus: () => fetch("/api/rag/status").then(json<import("./types").RagStatus>),
  reindexRag: () => post<{ ok: boolean; started?: boolean; already?: boolean }>("/api/rag/reindex", {}),
  skills: () => fetch("/api/skills").then(json<{ skills: import("./types").Skill[] }>),
  saveSkill: (body: {
    id?: string;
    title?: string;
    description?: string;
    icon?: string;
    mode?: string;
    requiresLocalBrain?: boolean;
    inputs?: import("./types").SkillInput[];
    prompt?: string;
    markdown?: string;
  }) => post<{ ok: boolean; skill: import("./types").Skill }>("/api/skills", body),
  deleteSkill: (id: string) =>
    fetch(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }).then(json<{ ok: boolean }>),
  setMobileBridge: (body: {
    enabled?: boolean;
    publicUrl?: string | null;
    useTunnel?: boolean;
    tunnelToken?: string | null;
    linkTtlSec?: number;
    regenerateToken?: boolean;
  }) => post<{ ok: boolean }>("/api/connectors/mobilebridge", body),
  setWebBrowser: (body: { enabled?: boolean; engine?: "auto" | "headless"; searchApiKey?: string | null }) =>
    post<{ ok: boolean }>("/api/connectors/webbrowser", body),
  upsertMcpServer: (body: {
    id?: string;
    name?: string;
    transport?: "stdio" | "http";
    command?: string;
    args?: string[];
    url?: string;
    enabled?: boolean;
    localOnly?: boolean;
  }) => post<{ ok: boolean; server?: unknown }>("/api/connectors/mcp", body),
  deleteMcpServer: (id: string) =>
    fetch(`/api/connectors/mcp/${id}`, { method: "DELETE" }).then(json<{ ok: boolean }>),
  respondApproval: (id: string, approved: boolean) =>
    post<{ ok: boolean }>(`/api/approvals/${id}`, { approved }),
  openSystemPath: (path: string) => post<{ ok: boolean }>("/api/system/open", { path }),
  revealFile: (path: string) => post<{ ok: boolean }>("/api/system/reveal-file", { path }),
  restoreDocx: (body: { path: string; backup?: string }) => post<{ ok: boolean }>("/api/docx/restore", body),

  tasks: () => fetch("/api/tasks").then(json<{ tasks: Task[] }>),
  messages: () => fetch("/api/messages").then(json<{ messages: AgentMessage[] }>),

  // ---- Builder team board -----------------------------------------------------
  builderPresets: () => fetch("/api/builder/presets").then(json<{ presets: import("./types").BuilderPresetInfo[] }>),
  builderAgents: () => fetch("/api/builder/agents").then(json<{ agents: import("./types").BuilderAgent[] }>),
  saveBuilderAgent: (agentId: string, prompt: string) =>
    fetch(`/api/builder/agents/${encodeURIComponent(agentId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt }),
    }).then(json<{ ok: boolean }>),
  chatBuilderAgent: (agentId: string, message: string) =>
    post<{ reply: string }>(`/api/builder/agents/${encodeURIComponent(agentId)}/chat`, { message }),
  builderMissions: () => fetch("/api/builder/missions").then(json<{ missions: import("./types").BoardMission[] }>),
  builderBoard: (missionId: string) =>
    fetch(`/api/builder/missions/${encodeURIComponent(missionId)}/board`).then(json<{ board: import("./types").BoardSnapshot }>),
  overrideBuilderTask: (taskId: string, action: "retry" | "approve" | "override") =>
    post<{ ok: boolean; task: import("./types").BoardTask; board: import("./types").BoardSnapshot }>(`/api/builder/tasks/${encodeURIComponent(taskId)}/override`, { action }),
  resumeBuilderMission: (missionId: string, tokenBudget?: number) =>
    post<{ ok: boolean; missionId: string }>(`/api/builder/missions/${encodeURIComponent(missionId)}/resume`, { tokenBudget }),

  uploadFile: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return fetch("/api/chat/upload", { method: "POST", body: form }).then(json<import("./types").UploadedAttachment>);
  },
};

/**
 * POST /api/chat/stream — parses the run-scoped SSE stream from the
 * 3-agent orchestrator. `onEvent` fires per CrewEvent; resolves on stream end.
 */
export async function streamChat(
  body: { prompt: string; sessionId?: string; mode?: string; attachmentIds?: string[]; teamPreset?: string; tokenBudget?: number },
  onEvent: (evt: CrewEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `HTTP ${res.status}`);
  }
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          onEvent(JSON.parse(line.slice(5)) as CrewEvent);
        } catch {
          /* ignore malformed frames */
        }
      }
    }
  }
}

/** Subscribe to the global SSE bus. Returns an unsubscribe fn. */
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
