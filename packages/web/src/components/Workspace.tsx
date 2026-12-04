import { PanelLeftClose, PanelLeftOpen, PanelRight, RefreshCw, SendHorizonal } from "lucide-react";
import { useState } from "react";
import type {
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
  ProviderInfo,
  SubagentState,
  Task,
} from "../types";
import { ChatFeed } from "./ChatFeed";
import { ConnectorsView } from "./ConnectorsView";
import { CrewBrain, type CloudCfg } from "./CrewBrain";
import { ModeToggle } from "./ModeToggle";
import { NotesView } from "./NotesView";
import { Rail, type NavView } from "./Rail";
import { SubagentPanel } from "./SubagentPanel";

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
  onSend: (prompt: string) => void;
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
  builder: "Describe what to build — 3 sub-agents will work in the side pane",
};

export function Workspace(props: WorkspaceProps) {
  const [draft, setDraft] = useState("");
  const activeProvider = props.providers.find((p) => p.active);
  const canSend = !props.running && Boolean(activeProvider?.ready);
  const showPane = props.view === "chat" && props.paneOpen;

  const send = () => {
    const prompt = draft.trim();
    if (!prompt || !canSend) return;
    setDraft("");
    props.onSend(prompt);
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
            <div className="flex min-w-0 flex-1 flex-col">
              <ChatFeed
                items={props.feed}
                runStatus={props.runStatus}
                onRespondApproval={props.onRespondApproval}
                empty={
                  <div className="max-w-sm text-center">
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
                }
              />

              <div className="shrink-0 px-4 pb-4">
                <div className="mx-auto max-w-3xl">
                  <div className="rounded-2xl border border-zinc-300 bg-white shadow-sm focus-within:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900 dark:focus-within:border-indigo-500">
                    <textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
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
                      <ModeToggle mode={props.mode} onChange={props.onModeChange} />
                      <button
                        onClick={send}
                        disabled={!canSend || !draft.trim()}
                        className="rounded-xl bg-zinc-900 p-2 text-white hover:bg-zinc-700 disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
                        title="Send"
                      >
                        <SendHorizonal size={16} />
                      </button>
                    </div>
                  </div>
                  <p className="mt-1.5 flex items-center justify-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-600">
                    <span>
                      {props.running
                        ? (props.runStatus ?? "Working…")
                        : `Brain: ${activeProvider?.label ?? "none"} · ${activeProvider?.modelName ?? ""}`}
                    </span>
                    {props.ctxUsage && (
                      <ContextMeter usage={props.ctxUsage} compacting={props.compacting} onCompact={props.onCompact} />
                    )}
                  </p>
                </div>
              </div>
            </div>

            {showPane && (
              <div className="w-1/2 shrink-0 border-l border-zinc-200 bg-zinc-50/50 dark:border-zinc-800 dark:bg-zinc-950/40">
                <SubagentPanel
                  subagents={props.subagents}
                  previews={props.previews}
                  tab={props.paneTab}
                  onTab={props.onPaneTab}
                  onOpenFile={props.onOpenFile}
                  onRestore={props.onRestoreBackup}
                />
              </div>
            )}
          </div>
        ) : props.view === "notes" ? (
          <NotesView refreshKey={props.notesRefreshKey} />
        ) : (
          <ConnectorsView refreshKey={props.connectorsRefreshKey} />
        )}
      </div>
    </div>
  );
}
