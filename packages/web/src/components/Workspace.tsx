import { Brain, FileText, KanbanSquare, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, RefreshCw, SendHorizonal, Square, UploadCloud, X, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type {
  ActionStep,
  ChatSessionMeta,
  ContextUsage,
  DownloadProgress,
  EngineStatus,
  FeedItem,
  HardwareResponse,
  HardwareStats,
  Mode,
  PreviewPayload,
  ProviderId,
  FileCard,
  UploadedAttachment,
  ProviderInfo,
  Skill,
  SubagentState,
  Task,
  BoardMission,
  BoardSnapshot,
  BuilderAgent,
  BuilderPresetInfo,
} from "../types";
import { ChatFeed } from "./ChatFeed";
import { ConnectorsView } from "./ConnectorsView";
import { CrewBrain, type CloudCfg } from "./CrewBrain";
import { ModeToggle } from "./ModeToggle";
import { NotesView } from "./NotesView";
import { Rail, type NavView } from "./Rail";
import { interpolatePrompt, SkillsModal } from "./SkillsModal";
import { BuilderPanel } from "./BuilderPanel";
import { SubagentPanel } from "./SubagentPanel";
import { ThinkingPanel } from "./ThinkingPanel";

export interface WorkspaceProps {
  hw: HardwareResponse;
  /** Live RAM snapshot (null until the first poll lands). */
  ram: HardwareStats | null;
  /** Live context-window usage for the active session. */
  ctxUsage: ContextUsage | null;
  compacting: boolean;
  providers: ProviderInfo[];
  sessions: ChatSessionMeta[];
  activeSessionId: string | null;
  feed: FeedItem[];
  running: boolean;
  runStatus: string | null;
  view: NavView;
  railCollapsed: boolean;
  dark: boolean;
  tasks: Task[];
  progress: Record<string, DownloadProgress>;
  engineStatus: EngineStatus;
  notesRefreshKey: number;
  connectorsActive: boolean;
  connectorsRefreshKey: number;
  mode: Mode;
  paneOpen: boolean;
  paneTab: "agents" | "preview";
  subagents: SubagentState[];
  previews: PreviewPayload[];
  /** Thinking & Actions drawer open state + contents for the latest turn. */
  thinkingOpen: boolean;
  turnSteps: ActionStep[];
  turnThinking: string;
  onToggleThinking: (open: boolean) => void;
  /** Builder team-board state + actions (Clawboo-style studio). */
  builder?: {
    board: BoardSnapshot | null;
    missions: BoardMission[];
    agents: BuilderAgent[];
    presets: BuilderPresetInfo[];
    teamPreset: string;
    teamBudget: number;
    liveOutput: Record<string, string>;
    onTeamPreset: (id: string) => void;
    onTeamBudget: (n: number) => void;
    onOverrideTask: (taskId: string, action: "retry" | "approve" | "override") => void;
    onResumeMission: (missionId: string) => void;
    onSelectMission: (missionId: string) => void;
    onSaveAgent: (agentId: string, prompt: string) => Promise<void>;
  };
  cloud: CloudCfg;
  onModeChange: (m: Mode) => void;
  onTogglePane: () => void;
  onPaneTab: (tab: "agents" | "preview") => void;
  onOpenFile: (path: string) => void;
  onRestoreBackup: (path: string, backup?: string) => void;
  onRespondApproval: (id: string, approved: boolean) => void;
  onNav: (v: NavView) => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onToggleRail: () => void;
  onToggleDark: () => void;
  onSelectProvider: (id: ProviderId) => void;
  onSaveCloud: (patch: { openrouterService?: string; openrouterModel?: string; openrouterModelAdd?: string }) => void;
  onSwitchModel: (id: string) => void;
  onDownloadModel: (id: string) => void;
  onUnloadModel: () => void;
  modelSettings: Record<string, import("../types").ModelSettings>;
  onSaveModelSettings: (modelId: string, patch: import("../types").ModelSettings) => void;
  onReloadModel: (id: string) => void;
  onRegisterModel: (input: { path?: string; url?: string; label?: string }) => void;
  onRemoveModel: (id: string) => void;
  onOpenSettings: () => void;
  onSend: (prompt: string, attachments?: UploadedAttachment[], mode?: Mode) => void;
  /** Abort the in-flight generation (Stop ■). */
  onStop?: () => void;
  onUpload: (file: File) => Promise<UploadedAttachment>;
  /** Open a file card's before/after diff in the Workbench preview tab. */
  onViewDiff: (file: FileCard) => void;
  /** Boss Alert recovery action (Continue / Compact & Retry / Retry). */
  onBossRecover?: (action: "continue" | "retry" | "compact_and_retry") => void;
  onCompact: () => void;
  onBackToOnboarding: () => void;
}

const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);

/** Cursor/Devin-style context bar — usage % + manual compact. */
function ContextMeter({ usage, compacting, onCompact }: { usage: ContextUsage; compacting: boolean; onCompact: () => void }) {
  const pct = Math.min(1, usage.usedTokens / usage.contextSize);
  const tone = pct >= 0.9 ? "text-red-600 dark:text-red-400" : pct >= 0.75 ? "text-amber-600 dark:text-amber-400" : "text-zinc-400 dark:text-zinc-500";
  const bar = pct >= 0.9 ? "bg-red-500" : pct >= 0.75 ? "bg-amber-500" : "bg-emerald-500";
  const b = usage.breakdown;
  return (
    <span className={`inline-flex items-center gap-1.5 ${tone}`} title={`System & Tools: ~${b.systemTools} tokens\nChat History: ~${b.history} tokens\nAvailable Headroom: ~${b.headroom} tokens\nAuto-compact at ${usage.compactAt}%`}>
      <span className="relative h-3.5 w-3.5">
        <svg viewBox="0 0 20 20" className="h-3.5 w-3.5 -rotate-90">
          <circle cx="10" cy="10" r="8" fill="none" strokeWidth="3" className="stroke-zinc-200 dark:stroke-zinc-700" />
          <circle
            cx="10" cy="10" r="8" fill="none" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={`${pct * 50.3} 50.3`}
            className={bar.replace("bg-", "stroke-")}
          />
        </svg>
      </span>
      <span className="tabular-nums">
        Context: {fmtK(usage.usedTokens)} / {fmtK(usage.contextSize)} tokens ({Math.round(pct * 100)}%)
      </span>
      <button
        onClick={onCompact}
        disabled={compacting}
        className="ml-1 inline-flex items-center gap-1 rounded-full border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-500 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
        title="Summarize older turns now to free context"
      >
        <RefreshCw size={10} className={compacting ? "animate-spin" : ""} />
        {compacting ? "Compacting…" : "Compact / Summarize"}
      </button>
    </span>
  );
}

/** Compact live-RAM pill — amber ≥85% used, red ≥95%. */
function RamPill({ stats }: { stats: HardwareStats }) {
  const pct = stats.totalRamGb > 0 ? stats.usedRamGb / stats.totalRamGb : 0;
  const tone =
    pct >= 0.95
      ? "border-red-300 text-red-600 dark:border-red-500/40 dark:text-red-400"
      : pct >= 0.85
        ? "border-amber-300 text-amber-600 dark:border-amber-500/40 dark:text-amber-400"
        : "border-zinc-200 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400";
  const headroom = Math.max(0, stats.totalRamGb - stats.usedRamGb).toFixed(1);
  return (
    <span
      className={`hidden items-center rounded-full border px-2.5 py-1 text-[11px] font-medium tabular-nums sm:flex ${tone}`}
      title={`System Used: ${stats.usedRamGb.toFixed(1)} GB\nLocal Model Footprint: ${stats.appRamGb > 0 ? `${stats.appRamGb.toFixed(1)} GB` : "—"}\nAvailable Headroom: ${headroom} GB\nBrain: ${stats.activeModelLabel}`}
    >
      RAM {stats.usedRamGb.toFixed(1)} / {stats.totalRamGb.toFixed(0)} GB ·{" "}
      {stats.appRamGb > 0 ? `Model ${stats.appRamGb.toFixed(1)} GB` : "Cloud"}
    </span>
  );
}

const MODE_PLACEHOLDER: Record<Mode, string> = {
  qa: "Ask anything…",
  agent: "Give the agent a task…",
  builder: "Describe the mission — your team decomposes it onto a live board",
};

const UPLOAD_RE = /\.(pdf|docx|txt|md)$/i;

export function Workspace(props: WorkspaceProps) {
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<UploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillsInitialId, setSkillsInitialId] = useState<string | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const activeProvider = props.providers.find((p) => p.active);
  const canSend = !props.running && Boolean(activeProvider?.ready);
  const showPane = props.view === "chat" && props.paneOpen;

  const refreshSkills = () => void api.skills().then((r) => setSkills(r.skills)).catch(() => setSkills([]));
  useEffect(refreshSkills, []);

  /** 1-click skill run — interpolates inputs, switches mode, streams the turn. */
  const runSkill = (skill: Skill, vars: Record<string, string> = {}) => {
    if (skill.locked) return;
    props.onModeChange(skill.mode);
    props.onSend(interpolatePrompt(skill.prompt, vars), undefined, skill.mode);
  };

  const openSkills = (skillId?: string) => {
    setSkillsInitialId(skillId);
    setSkillsOpen(true);
  };

  const addFiles = (files: Iterable<File>) => {
    const docs = [...files].filter((f) => UPLOAD_RE.test(f.name));
    if (docs.length === 0) {
      setUploadError("Only .pdf, .docx, .txt and .md files can be attached");
      return;
    }
    setUploadError(null);
    setUploading(true);
    void Promise.all(docs.map((f) => props.onUpload(f)))
      .then((atts) => setPending((p) => [...p, ...atts]))
      .catch((e) => setUploadError(e instanceof Error ? e.message : String(e)))
      .finally(() => setUploading(false));
  };

  const send = () => {
    const prompt = draft.trim();
    if (!prompt || !canSend || uploading) return;
    setDraft("");
    const atts = pending;
    setPending([]);
    props.onSend(prompt, atts.length ? atts : undefined);
  };

  return (
    <div className="flex h-full">
      <Rail
        collapsed={props.railCollapsed}
        view={props.view}
        sessions={props.sessions}
        activeSessionId={props.activeSessionId}
        dark={props.dark}
        connectorsActive={props.connectorsActive}
        onToggleDark={props.onToggleDark}
        onNav={props.onNav}
        onNewChat={props.onNewChat}
        onSelectSession={props.onSelectSession}
        onDeleteSession={props.onDeleteSession}
        onOpenSettings={props.onOpenSettings}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800">
          <button
            onClick={props.onToggleRail}
            className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            title={props.railCollapsed ? "Open sidebar" : "Close sidebar"}
          >
            {props.railCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>

          {props.view === "chat" ? (
            <CrewBrain
              providers={props.providers}
              cloud={props.cloud}
              cards={props.hw.cards}
              progress={props.progress}
              engineStatus={props.engineStatus}
              onSelectProvider={props.onSelectProvider}
              onSwitchModel={props.onSwitchModel}
              onDownloadModel={props.onDownloadModel}
              onUnloadModel={props.onUnloadModel}
              onSaveCloud={props.onSaveCloud}
              onOpenSettings={props.onOpenSettings}
              modelSettings={props.modelSettings}
              onSaveModelSettings={props.onSaveModelSettings}
              onReloadModel={props.onReloadModel}
              onRegisterModel={props.onRegisterModel}
              onRemoveModel={props.onRemoveModel}
            />
          ) : (
            <span className="text-sm font-medium">
              {props.view === "notes" ? "Agent notes" : "Connectors"}
            </span>
          )}

          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-xs text-zinc-400 lg:inline">
              {props.hw.cpuModel} · {props.hw.totalRamGb} GB
            </span>
            {props.ram && <RamPill stats={props.ram} />}
            {props.view === "chat" && (
              <button
                onClick={props.onTogglePane}
                className={`rounded-lg p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                  props.paneOpen ? "text-indigo-500" : "text-zinc-500"
                }`}
                title={props.paneOpen ? "Close sub-agent pane" : "Open sub-agent pane"}
              >
                <PanelRight size={16} />
              </button>
            )}
          </div>
        </header>

        {props.view === "chat" ? (
          <div className="flex min-h-0 flex-1">
            <div
              className="relative flex min-w-0 flex-1 flex-col"
              onDragEnter={(e) => {
                e.preventDefault();
                dragDepth.current++;
                setDragging(true);
              }}
              onDragOver={(e) => e.preventDefault()}
              onDragLeave={(e) => {
                e.preventDefault();
                if (--dragDepth.current <= 0) {
                  dragDepth.current = 0;
                  setDragging(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                dragDepth.current = 0;
                setDragging(false);
                addFiles(e.dataTransfer.files);
              }}
            >
              {dragging && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-indigo-400 bg-indigo-50/80 dark:bg-indigo-500/10">
                  <span className="flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-indigo-600 shadow dark:bg-zinc-900 dark:text-indigo-300">
                    <UploadCloud size={16} /> Drop a .pdf or .docx to attach it
                  </span>
                </div>
              )}
              <ChatFeed
                items={props.feed}
                runStatus={props.runStatus}
                onRespondApproval={props.onRespondApproval}
                onViewDiff={props.onViewDiff}
                onBossRecover={props.onBossRecover}
                empty={
                  <div className="w-full max-w-lg">
                    <div className="text-center">
                      <h2 className="text-lg font-medium">What should the crew work on?</h2>
                      <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
                        Q&A chats directly, Agent runs one autonomous agent, and Builder dispatches
                        three sub-agents in the side pane.
                      </p>
                      {!activeProvider?.ready && (
                        <p className="mt-3 text-xs text-amber-600 dark:text-amber-400">
                          {activeProvider?.readyHint ?? "Select a ready brain above"}
                        </p>
                      )}
                    </div>
                    {skills && skills.length > 0 && (
                      <div className="mt-6">
                        <p className="mb-2 flex items-center justify-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                          <Zap size={11} /> 1-Click Skills
                        </p>
                        <div className="grid grid-cols-2 gap-2">
                          {skills.slice(0, 6).map((s) => (
                            <button
                              key={s.id}
                              onClick={() => (s.inputs.length ? openSkills(s.id) : runSkill(s))}
                              disabled={s.locked}
                              className="flex flex-col items-start gap-1 rounded-xl border border-zinc-200 bg-white p-3 text-left transition hover:border-indigo-300 hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900/60 dark:hover:border-indigo-500/40"
                            >
                              <span className="flex w-full items-center justify-between">
                                <span className="text-[12.5px] font-medium leading-tight">{s.title}</span>
                                {s.locked && <span className="text-[9px] font-medium uppercase text-amber-500">local</span>}
                              </span>
                              {s.description && (
                                <span className="line-clamp-2 text-[10.5px] leading-snug text-zinc-500 dark:text-zinc-400">{s.description}</span>
                              )}
                            </button>
                          ))}
                        </div>
                        {skills.length > 6 && (
                          <button
                            onClick={() => openSkills()}
                            className="mt-2 w-full rounded-lg py-1.5 text-xs text-indigo-500 hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
                          >
                            All {skills.length} skills…
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                }
              />

              <div className="shrink-0 px-4 pb-4">
                <div className="mx-auto max-w-3xl">
                  {props.mode === "builder" && !props.paneOpen && props.builder?.board && (
                    <div className="mb-2 flex justify-center">
                      <button
                        onClick={props.onTogglePane}
                        className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-white px-3 py-1 text-[11px] text-indigo-600 shadow-sm hover:border-indigo-400 dark:border-indigo-500/40 dark:bg-zinc-900 dark:text-indigo-300"
                      >
                        <KanbanSquare size={12} />
                        View Board
                        {(() => {
                          const n = props.builder!.board!.tasks.filter((t) => t.status === "needs_you" || t.status === "failed").length;
                          return n > 0 ? ` (${n} need${n === 1 ? "s" : ""} you)` : "";
                        })()}
                      </button>
                    </div>
                  )}
                  {!props.thinkingOpen && (props.turnThinking.length > 0 || props.turnSteps.length > 0) && (
                    <div className="mb-2 flex justify-center">
                      <button
                        onClick={() => props.onToggleThinking(true)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-3 py-1 text-[11px] text-zinc-500 shadow-sm hover:border-indigo-300 hover:text-indigo-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:text-indigo-400"
                      >
                        {props.running ? (
                          <>
                            <span className="relative flex h-2 w-2">
                              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-indigo-400 opacity-75" />
                              <span className="relative inline-flex h-2 w-2 rounded-full bg-indigo-500" />
                            </span>
                            See what I'm thinking…
                            {[...props.turnSteps].reverse().find((s) => s.state === "running") && (
                              <span className="max-w-40 truncate text-zinc-400 dark:text-zinc-500">
                                · {[...props.turnSteps].reverse().find((s) => s.state === "running")!.title}
                              </span>
                            )}
                          </>
                        ) : (
                          <>
                            <Brain size={12} className="text-zinc-400" />
                            See what I'm thinking{props.turnSteps.length > 0 ? ` (${props.turnSteps.length} steps)` : ""}
                          </>
                        )}
                      </button>
                    </div>
                  )}
                  {pending.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {pending.map((a) => (
                        <span
                          key={a.attachmentId}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                        >
                          <FileText size={12} className="text-indigo-500" />
                          {a.filename}
                          {a.pageCount ? <span className="text-zinc-400">· {a.pageCount}p</span> : null}
                          <button
                            onClick={() => setPending((p) => p.filter((x) => x.attachmentId !== a.attachmentId))}
                            className="ml-0.5 rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-600 dark:hover:bg-zinc-700"
                            title="Remove"
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="rounded-2xl border border-zinc-300 bg-white shadow-sm focus-within:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900 dark:focus-within:border-indigo-500">
                    <textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && props.running) {
                          e.preventDefault();
                          props.onStop?.();
                          return;
                        }
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          send();
                        }
                      }}
                      rows={2}
                      placeholder={
                        activeProvider?.ready ? MODE_PLACEHOLDER[props.mode] : "Pick a ready brain first (top bar)"
                      }
                      className="max-h-40 w-full resize-none bg-transparent px-4 pt-3 text-sm outline-none placeholder:text-zinc-400"
                    />
                    <div className="flex items-center justify-between px-2 pb-2">
                      <div className="flex items-center gap-1">
                        <ModeToggle mode={props.mode} onChange={props.onModeChange} />
                        {props.mode === "builder" && props.builder && props.builder.presets.length > 0 && (
                          <select
                            value={props.builder.teamPreset}
                            onChange={(e) => props.builder!.onTeamPreset(e.target.value)}
                            disabled={props.running}
                            className="max-w-28 rounded-lg border border-zinc-200 bg-white px-1.5 py-1 text-[10.5px] text-zinc-600 outline-none hover:border-indigo-300 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                            title="Team preset for the next Builder mission"
                          >
                            {props.builder.presets.map((p) => (
                              <option key={p.id} value={p.id}>{p.label}</option>
                            ))}
                          </select>
                        )}
                        {props.mode === "builder" && props.builder && (
                          <input
                            type="number"
                            min={0}
                            step={10000}
                            value={props.builder.teamBudget || ""}
                            onChange={(e) => props.builder!.onTeamBudget(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                            disabled={props.running}
                            placeholder="budget"
                            className="w-16 rounded-lg border border-zinc-200 bg-white px-1.5 py-1 text-[10.5px] text-zinc-600 outline-none placeholder:text-zinc-400 hover:border-indigo-300 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                            title="Mission token budget (0 = unlimited) — warns at 80%, auto-pauses at 100%"
                          />
                        )}
                        <input
                          ref={fileInput}
                          type="file"
                          accept=".pdf,.docx,.txt,.md"
                          multiple
                          className="hidden"
                          onChange={(e) => {
                            addFiles(e.target.files ?? []);
                            e.target.value = "";
                          }}
                        />
                        <button
                          onClick={() => fileInput.current?.click()}
                          disabled={uploading}
                          className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
                          title="Attach a .pdf, .docx, .txt or .md"
                        >
                          <Paperclip size={16} className={uploading ? "animate-pulse" : ""} />
                        </button>
                        <button
                          onClick={() => openSkills()}
                          disabled={props.running}
                          className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-indigo-600 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-indigo-300"
                          title="1-Click Skills"
                        >
                          <Zap size={16} />
                        </button>
                      </div>
                      {props.running ? (
                        <button
                          onClick={props.onStop}
                          className="rounded-xl bg-rose-600 p-2 text-white hover:bg-rose-500"
                          title="Stop generating (Esc)"
                        >
                          <Square size={16} fill="currentColor" />
                        </button>
                      ) : (
                        <button
                          onClick={send}
                          disabled={!canSend || !draft.trim() || uploading}
                          className="rounded-xl bg-zinc-900 p-2 text-white hover:bg-zinc-700 disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
                          title="Send"
                        >
                          <SendHorizonal size={16} />
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="mt-1.5 flex items-center justify-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-600">
                    <span>
                      {uploadError ??
                        (props.running
                          ? (props.runStatus ?? "Working…")
                          : uploading
                            ? "Uploading attachment…"
                            : `Brain: ${activeProvider?.label ?? "none"} · ${activeProvider?.modelName ?? ""}`)}
                    </span>
                    {props.ctxUsage && (
                      <ContextMeter usage={props.ctxUsage} compacting={props.compacting} onCompact={props.onCompact} />
                    )}
                  </p>
                </div>
              </div>
            </div>

            {props.thinkingOpen && props.view === "chat" && (
              <ThinkingPanel
                steps={props.turnSteps}
                thinking={props.turnThinking}
                running={props.running}
                onClose={() => props.onToggleThinking(false)}
              />
            )}

            {showPane && (
              <div className="w-1/2 shrink-0 border-l border-zinc-200 bg-zinc-50/50 dark:border-zinc-800 dark:bg-zinc-950/40">
                {props.mode === "builder" && props.builder ? (
                  <BuilderPanel
                    board={props.builder.board}
                    missions={props.builder.missions}
                    agents={props.builder.agents}
                    liveOutput={props.builder.liveOutput}
                    previews={props.previews}
                    steps={props.turnSteps}
                    thinking={props.turnThinking}
                    running={props.running}
                    onOverride={props.builder.onOverrideTask}
                    onResume={props.builder.onResumeMission}
                    onSelectMission={props.builder.onSelectMission}
                    onSaveAgent={props.builder.onSaveAgent}
                    onOpenFile={props.onOpenFile}
                    onRestore={props.onRestoreBackup}
                    onClosePane={props.onTogglePane}
                  />
                ) : (
                  <SubagentPanel
                    subagents={props.subagents}
                    previews={props.previews}
                    tab={props.paneTab}
                    onTab={props.onPaneTab}
                    onOpenFile={props.onOpenFile}
                    onRestore={props.onRestoreBackup}
                  />
                )}
              </div>
            )}
          </div>
        ) : props.view === "notes" ? (
          <NotesView refreshKey={props.notesRefreshKey} />
        ) : (
          <ConnectorsView refreshKey={props.connectorsRefreshKey} />
        )}
      </div>

      <SkillsModal
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
        skills={skills}
        onSkillsChanged={refreshSkills}
        initialSkillId={skillsInitialId}
        onRun={(prompt, mode) => {
          props.onModeChange(mode);
          props.onSend(prompt, undefined, mode);
        }}
      />
    </div>
  );
}
