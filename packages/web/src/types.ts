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
  /** Auto-discovered or user-registered .gguf (not a built-in preset). */
  custom?: boolean;
  /** Native trained context (n_ctx_train) — context above this extrapolates. */
  trainContextSize?: number;
}

export interface ModelSelection {
  recommendedId: string;
  allowedIds: string[];
  reason: string;
}

export interface ModelSettings {
  contextSize?: number;
  maxTokens?: number;
  temperature?: number;
  compactAt?: number;
}

export interface ContextUsage {
  usedTokens: number;
  contextSize: number;
  compactAt: number;
  breakdown: { systemTools: number; history: number; headroom: number };
}

export interface HardwareStats {
  totalRamGb: number;
  /** Real "used" memory — active + wired + compressed (Activity Monitor parity). */
  usedRamGb: number;
  /** localcrew + loaded GGUF footprint; 0 when the brain is a Cloud API. */
  appRamGb: number;
  activeModelLabel: string;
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

// ---- Lifecycle modes -------------------------------------------------------

/** Three lifecycle modes on the UI toggle. */
export type Mode = "qa" | "agent" | "builder";

/** Builder-mode sub-agents shown in the right split-pane. */
export type SubAgent = "architect" | "executor" | "reviewer";

/** Visible main-chat agent names. */
export type ChatAgent = "assistant" | "builder" | "system";

export interface AgentMessage {
  id: number;
  /** Unique id of the persisted workspace chat message (same turn). */
  messageId?: string;
  taskId: number | null;
  sessionId?: string;
  agent: ChatAgent | "coordinator" | "strategist";
  content: string;
  createdAt: string;
}

export interface ChatSessionMeta {
  id: string;
  title: string;
  provider: string;
  model: string;
  mode?: Mode;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface SessionMessage {
  /** Unique message id — matches live bubbles to persisted turns. */
  id?: string;
  role: "user" | "assistant";
  agent?: ChatAgent;
  content: string;
  ts: string;
  /** Monotonic position in the conversation — order by this, not timestamps. */
  seq?: number;
  kind?: "text" | "note";
  noteFile?: string;
  /** Documents the user attached to this message. */
  attachments?: Array<{ id: string; filename: string; sizeBytes?: number; mimeType?: string }>;
  /** Downloadable output files produced for this turn. */
  files?: FileCard[];
  /** User pressed Stop mid-generation — partial reply. */
  stopped?: boolean;
  stopReason?: string;
  bossAlert?: BossAlert;
  /** Reasoning stream captured during this turn (Thinking drawer). */
  thinkingLog?: string;
  /** Tool/action timeline produced during this turn. */
  actionSteps?: ActionStep[];
}

/** A document uploaded via the paperclip / drag-drop (parsed server-side). */
export interface UploadedAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  pageCount?: number;
  previewSnippet?: string;
}

/** Downloadable output file rendered as a card under the assistant's reply. */
export interface FileCard {
  fileId: string;
  filename: string;
  sizeBytes: number;
  downloadUrl: string;
  diffSummary?: string;
  beforeText?: string;
  afterText?: string;
  /** Original on-disk path for in-place edits — powers "Reveal in Finder". */
  revealPath?: string;
  /** PDF pipeline — structural (vector-preserving) or reflow. */
  mode?: string;
  /** Inline before/after PDF preview endpoints. */
  beforeUrl?: string;
  afterUrl?: string;
}

export interface SubagentArtifact {
  name: SubAgent;
  title: string;
  output: string;
  ts: string;
}

export interface ChatSession extends ChatSessionMeta {
  messages: SessionMessage[];
  artifacts?: SubagentArtifact[];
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

export interface ConnectorState {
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
    /** Actually usable (enabled && local brain active). */
    active: boolean;
    /** Locked because a cloud brain is active / no local model loaded. */
    locked: boolean;
    allowedPaths: string[];
    /** Skip Approve/Deny cards for mutating local actions. */
    autoApprove: boolean;
    /** "Allow remote handoff to local Devin" — gates send_to_local_devin. */
    devinHandoff: boolean;
    /** Second Brain index status (FTS5 + embeddings over approved folders). */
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
    /** Locked while a cloud brain is active (file/Devin tools suspended). */
    locked: boolean;
    /** Bearer token — shown only in the local UI for copy-to-config. */
    apiToken: string;
    /** Base URL MCP clients should use. */
    mcpUrl: string;
    publicUrl?: string;
    tunnelRunning: boolean;
    tunnelError?: string;
    tunnelMode: "cloudflared" | "custom" | "none";
    linkTtlSec: number;
  };
  webBrowser: {
    enabled: boolean;
    engine: "auto" | "headless";
    /** A Brave Search API key is configured server-side (never exposed). */
    hasSearchApiKey: boolean;
  };
  mcp: {
    servers: McpServerState[];
  };
}

/** One external MCP server entry as reported by /api/connectors. */
export interface McpServerState {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  localOnly: boolean;
  connected: boolean;
  error?: string;
  toolCount: number;
}

/** Hosted OpenAI-compatible services selectable in the CREW BRAIN dropdown. */
export type CloudService = "openrouter" | "fireworks" | "openai" | "vertex" | "custom";

export const CLOUD_SERVICES: Record<CloudService, { label: string; baseUrl: string }> = {
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  fireworks: { label: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1" },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  vertex: { label: "Google Vertex / Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  custom: { label: "Custom", baseUrl: "" },
};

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
    service: CloudService;
    model: string;
    baseUrl: string;
    models: string[];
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
  | { type: "provider:updated"; providers: ProviderInfo[] }
  | { type: "approval:resolved"; approvalId: string; approved: boolean }
  | { type: "connector:updated"; connectors: ConnectorState }
  | { type: "builder:update"; missionId: string; board: BoardSnapshot };

/** One live action row in the Thinking & Actions drawer. */
export interface ActionStep {
  stepId: string;
  title: string;
  detail?: string;
  toolName?: string;
  state: "running" | "done" | "error";
  durationMs?: number;
}

/** Run-scoped events streamed by POST /api/chat/stream. */
export type CrewEvent =
  | { type: "run:started"; runId: string; sessionId: string; taskId?: number; mode: Mode }
  | { type: "run:status"; runId: string; label: string; tool?: string }
  | { type: "status"; runId: string; agent?: ChatAgent; step: ActionStep }
  | { type: "thinking"; runId: string; agent?: ChatAgent; delta: string }
  | { type: "agent:status"; runId: string; agent: ChatAgent; status: "thinking" | "writing" | "done" }
  | { type: "agent:token"; runId: string; agent: ChatAgent; text: string }
  | { type: "subagent_assigned"; runId: string; subagent: SubAgent; title: string }
  | { type: "subagent_chunk"; runId: string; subagent: SubAgent; text: string }
  | { type: "subagent_done"; runId: string; subagent: SubAgent }
  | {
      type: "approval_required";
      runId: string;
      approval: { id: string; tool: string; summary: string; detail: Record<string, unknown> };
    }
  | { type: "preview"; runId: string; preview: PreviewPayload }
  | { type: "file_ready"; runId: string; file: FileCard }
  // ---- Builder board events -------------------------------------------------
  | { type: "board_update"; runId: string; missionId: string; board: BoardSnapshot }
  | { type: "agent_handoff"; runId: string; missionId: string; agent: string; taskId: string; title: string }
  | { type: "memory_write"; runId: string; missionId: string; key: string; authorAgent: string }
  | { type: "verification_result"; runId: string; missionId: string; taskId: string; passed: boolean; reason?: string }
  | { type: "teammate_chunk"; runId: string; missionId: string; agent: string; taskId: string; text: string }
  | { type: "teammate_done"; runId: string; missionId: string; agent: string; taskId: string; output: string }
  | { type: "run:done"; runId: string; sessionId: string; outcome: "completed" | "clarify" | "error"; noteFile?: string; error?: string }
  | { type: "boss_alert"; runId: string; alert: BossAlert };

/** Rich artifact payload for the Workbench "Preview & Diff" tab. */
export interface PreviewPayload {
  kind: string; // "docx-diff" | "pdf-diff" | "code" | "markdown"
  path?: string;
  backupPath?: string;
  beforeText?: string;
  afterText?: string;
  title?: string;
  content?: string;
  /** Inline before/after PDF viewer endpoints. */
  beforeUrl?: string;
  afterUrl?: string;
  mode?: string;
}

/** One declared input field on a skill (rendered as a form control). */
export interface SkillInput {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  default?: string;
}

/** A shareable Markdown workflow — repo `skills/` + `~/.localcrew/skills/`. */
export interface Skill {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  mode: Mode;
  requiresLocalBrain: boolean;
  inputs: SkillInput[];
  prompt: string;
  builtin: boolean;
  custom: boolean;
  file: string;
  /** True when requiresLocalBrain && a cloud brain is active. */
  locked?: boolean;
}

/** Live Second Brain index status from GET /api/rag/status. */
export interface RagStatus {
  enabled: boolean;
  indexing: boolean;
  files: number;
  chunks: number;
  lastIndexedAt?: string;
  embedder: "ready" | "fts-only" | "loading";
  progress?: { filesDone: number; filesTotal: number; currentFile?: string };
  allowedPaths?: string[];
}

/** Live sub-agent card state for the right split-pane. */
export interface SubagentState {
  name: SubAgent;
  title: string;
  status: "queued" | "working" | "done";
  output: string;
}

// ---- Builder board (durable team studio) ------------------------------------

export type BoardTaskStatus = "needs_you" | "backlog" | "in_progress" | "review" | "done" | "failed";
export type BoardAssignee = "lead" | "researcher" | "builder" | "reviewer";

export interface BoardMission {
  id: string;
  title: string;
  teamPreset: string;
  status: "active" | "paused" | "needs_you" | "done" | "failed";
  tokenBudget: number;
  tokensUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface BoardTask {
  id: string;
  missionId: string;
  parentTaskId: string | null;
  title: string;
  description: string;
  assignee: BoardAssignee;
  status: BoardTaskStatus;
  depth: number;
  verifyCmd: string | null;
  verifyResult: string | null;
  outputSummary: string | null;
  claimedBy: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemory {
  id: number;
  missionId: string;
  key: string;
  value: string;
  authorAgent: string;
  createdAt: string;
}

export interface BoardAuditEvent {
  id: number;
  missionId: string;
  taskId: string | null;
  agent: string | null;
  type: string;
  payloadJson: string;
  createdAt: string;
}

export interface BoardSnapshot {
  mission: BoardMission;
  tasks: BoardTask[];
  memory: TeamMemory[];
  events: BoardAuditEvent[];
}

export interface BuilderPresetInfo {
  id: string;
  label: string;
  description: string;
  agents: Array<{ id: string; role: BoardAssignee; label: string; blurb: string; tools: string[] }>;
}

export interface BuilderAgent {
  id: string;
  presetId: string;
  role: BoardAssignee;
  label: string;
  blurb: string;
  tools: string[];
  systemPrompt: string;
  defaultPrompt?: string;
  custom: boolean;
}

/** Items rendered in the chat feed. `seq` is the monotonic render order. */
export interface BossAlert {
  messageId?: string;
  modelId?: string;
  stopReason:
    | "completed"
    | "user_stopped"
    | "max_tokens"
    | "context_full"
    | "premature_stop"
    | "tool_or_verify_failed"
    | "budget_or_step_limit"
    | "stream_timeout_or_stall"
    | "engine_error";
  severity: "warning" | "error";
  headline: string;
  detail: string;
  suggestedActions: Array<"continue" | "retry" | "compact_and_retry">;
  tokensUsed?: number;
  maxTokens?: number;
  ts: string;
}

export type FeedItem =
  | {
      kind: "user";
      id?: string;
      text: string;
      /** Documents attached to this message. */
      attachments?: Array<{ id: string; filename: string; sizeBytes?: number }>;
      ts: string;
      seq: number;
    }
  | {
      kind: "agent";
      id?: string;
      agent: ChatAgent;
      text: string;
      status: "thinking" | "writing" | "done";
      /** Live step label from run:status events ("Scanning ~/Downloads…"). */
      activity?: string;
      /** Download cards produced this turn (file_ready). */
      files?: FileCard[];
      /** User pressed Stop mid-stream — partial reply kept. */
      stopped?: boolean;
      /** Boss Alert — abnormal stop diagnosis rendered under this bubble. */
      bossAlert?: BossAlert;
      /** Reasoning stream for this turn (Thinking drawer). */
      thinking?: string;
      /** Tool/action timeline for this turn. */
      steps?: ActionStep[];
      persisted?: boolean;
      ts: string;
      seq: number;
    }
  | { kind: "note"; title: string; file: string; ts: string; seq: number }
  | {
      kind: "approval";
      id: string;
      tool: string;
      summary: string;
      detail: Record<string, unknown>;
      resolved?: "approved" | "denied";
      ts: string;
      seq: number;
    };
