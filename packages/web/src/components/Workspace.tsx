import { PanelLeftClose, PanelLeftOpen, SendHorizonal } from "lucide-react";
import { useState } from "react";
import type {
  ChatSessionMeta,
  CrewAgent,
  DownloadProgress,
  EngineStatus,
  FeedItem,
  HardwareResponse,
  ProviderId,
  ProviderInfo,
  Task,
} from "../types";
import { ChatFeed } from "./ChatFeed";
import { ModelSwitcher } from "./ModelSwitcher";
import { NotesView } from "./NotesView";
import { ProviderSwitcher } from "./ProviderSwitcher";
import { Rail, type NavView } from "./Rail";

export interface WorkspaceProps {
  hw: HardwareResponse;
  providers: ProviderInfo[];
  sessions: ChatSessionMeta[];
  activeSessionId: string | null;
  feed: FeedItem[];
  running: boolean;
  view: NavView;
  railCollapsed: boolean;
  dark: boolean;
  tasks: Task[];
  progress: Record<string, DownloadProgress>;
  engineStatus: EngineStatus;
  notesRefreshKey: number;
  agentStatus: Record<CrewAgent, "idle" | "working">;
  onNav: (v: NavView) => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onToggleRail: () => void;
  onToggleDark: () => void;
  onSelectProvider: (id: ProviderId) => void;
  onSwitchModel: (id: string) => void;
  onDownloadModel: (id: string) => void;
  onUnloadModel: () => void;
  onOpenSettings: () => void;
  onSend: (prompt: string) => void;
  onBackToOnboarding: () => void;
}

export function Workspace(props: WorkspaceProps) {
  const [draft, setDraft] = useState("");
  const activeProvider = props.providers.find((p) => p.active);
  const canSend = !props.running && Boolean(activeProvider?.ready);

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
            <div className="flex items-center gap-2">
              <ProviderSwitcher
                providers={props.providers}
                onSelect={props.onSelectProvider}
                onOpenSettings={props.onOpenSettings}
              />
              <ModelSwitcher
                cards={props.hw.cards}
                progress={props.progress}
                engineStatus={props.engineStatus}
                onSwitch={props.onSwitchModel}
                onDownload={props.onDownloadModel}
                onUnload={props.onUnloadModel}
              />
            </div>
          ) : (
            <span className="text-sm font-medium">Agent notes</span>
          )}

          <div className="ml-auto flex items-center gap-3">
            <AgentStatusRow agents={props.agentStatus} />
            <span className="hidden text-xs text-zinc-400 lg:inline">
              {props.hw.cpuModel} · {props.hw.totalRamGb} GB
            </span>
          </div>
        </header>

        {props.view === "chat" ? (
          <>
            <ChatFeed
              items={props.feed}
              empty={
                <div className="max-w-sm text-center">
                  <h2 className="text-lg font-medium">What should the crew work on?</h2>
                  <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
                    Describe a goal in plain words — the Coordinator breaks it down, the Strategist
                    plans it, and the Builder produces the deliverable.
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
                <div className="flex items-end gap-2 rounded-2xl border border-zinc-300 bg-white p-2 shadow-sm focus-within:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900 dark:focus-within:border-indigo-500">
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        send();
                      }
                    }}
                    rows={1}
                    placeholder={
                      activeProvider?.ready ? "Message the crew…" : "Pick a ready brain first (top bar)"
                    }
                    className="max-h-40 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-zinc-400"
                  />
                  <button
                    onClick={send}
                    disabled={!canSend || !draft.trim()}
                    className="rounded-xl bg-zinc-900 p-2 text-white hover:bg-zinc-700 disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
                    title="Send"
                  >
                    <SendHorizonal size={16} />
                  </button>
                </div>
                <p className="mt-1.5 text-center text-[11px] text-zinc-400 dark:text-zinc-600">
                  {props.running ? "Crew is working…" : `Brain: ${activeProvider?.label ?? "none"} · ${activeProvider?.modelName ?? ""}`}
                </p>
              </div>
            </div>
          </>
        ) : (
          <NotesView refreshKey={props.notesRefreshKey} />
        )}
      </div>
    </div>
  );
}

function AgentStatusRow({ agents }: { agents: Record<CrewAgent, "idle" | "working"> }) {
  const meta = {
    coordinator: "bg-indigo-500",
    strategist: "bg-amber-500",
    builder: "bg-emerald-500",
  } as const;
  return (
    <div className="hidden items-center gap-3 md:flex" title="Crew status">
      {(Object.keys(meta) as CrewAgent[]).map((a) => (
        <span key={a} className="flex items-center gap-1 text-[11px] capitalize text-zinc-500 dark:text-zinc-400">
          <span className={`h-1.5 w-1.5 rounded-full ${meta[a]} ${agents[a] === "working" ? "animate-pulse" : "opacity-40"}`} />
          {a}
        </span>
      ))}
    </div>
  );
}
