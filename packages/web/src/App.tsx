import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, onServerEvent, streamChat } from "./api";
import type { NavView } from "./components/Rail";
import { Onboarding } from "./components/Onboarding";
import { SettingsModal } from "./components/SettingsModal";
import { Workspace } from "./components/Workspace";
import type {
  AgentMessage,
  AppSettings,
  ChatSessionMeta,
  CrewAgent,
  DownloadProgress,
  EngineStatus,
  FeedItem,
  HardwareResponse,
  ProviderId,
  ProviderInfo,
  Task,
} from "./types";

const now = () => new Date().toISOString();

export function App() {
  const [hw, setHw] = useState<HardwareResponse | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [running, setRunning] = useState(false);
  const [view, setView] = useState<NavView>("chat");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("idle");
  const [notesRefreshKey, setNotesRefreshKey] = useState(0);
  const [entered, setEntered] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dark, setDark] = useState(
    () =>
      localStorage.getItem("localcrew-theme") === "dark" ||
      (!localStorage.getItem("localcrew-theme") && window.matchMedia("(prefers-color-scheme: dark)").matches),
  );

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("localcrew-theme", dark ? "dark" : "light");
  }, [dark]);

  const refreshModels = useCallback(async () => {
    const res = await api.models();
    setHw((prev) => (prev ? { ...prev, selection: res.selection, cards: res.cards } : prev));
  }, []);

  const refreshProviders = useCallback(async () => {
    const res = await api.providers();
    setProviders(res.providers);
  }, []);

  // ---- Live feed helpers --------------------------------------------------
  /** Update the most recent non-persisted agent item for `agent`, or create one. */
  const updateLiveAgent = (agent: CrewAgent, fn: (item: Extract<FeedItem, { kind: "agent" }>) => Extract<FeedItem, { kind: "agent" }>) => {
    setFeed((items) => {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it?.kind === "agent" && it.agent === agent && !it.persisted) {
          const next = [...items];
          next[i] = fn(it);
          return next;
        }
      }
      return [...items, fn({ kind: "agent", agent, text: "", status: "thinking", ts: now() })];
    });
  };

  const mergePersistedMessage = useCallback((m: AgentMessage) => {
    setFeed((items) => {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it?.kind === "agent" && it.agent === m.agent && !it.persisted) {
          const next = [...items];
          next[i] = { ...it, text: m.content, status: "done", persisted: true };
          return next;
        }
      }
      return [...items, { kind: "agent", agent: m.agent, text: m.content, status: "done", persisted: true, ts: m.createdAt }];
    });
  }, []);

  // ---- Initial data --------------------------------------------------------
  useEffect(() => {
    Promise.all([
      api.hardware().then(setHw),
      api.providers().then((r) => setProviders(r.providers)),
      api.chats().then((r) => setSessions(r.sessions)),
      api.tasks().then((r) => setTasks(r.tasks)),
      api.settings().then(setSettings),
    ])
      .then(() => setEntered((e) => e ?? false)) // decided below once data is in
      .catch((e) => setLoadError(String(e)));
  }, []);

  // Returning users skip onboarding: a model downloaded, an API key saved, or
  // past chats present means the app was already set up.
  useEffect(() => {
    if (entered !== false) return;
    const returning =
      hw?.cards.some((c) => c.downloaded) || settings?.openrouter.hasKey || sessions.length > 0;
    if (returning) setEntered(true);
  }, [entered, hw, settings, sessions]);

  // ---- Global SSE bus -------------------------------------------------------
  useEffect(() => {
    return onServerEvent((evt) => {
      switch (evt.type) {
        case "download:progress":
          setProgress((p) => ({ ...p, [evt.modelId]: { modelId: evt.modelId, percent: evt.percent, bytesPerSecond: evt.bytesPerSecond, downloadedBytes: evt.downloadedBytes, totalBytes: evt.totalBytes } }));
          break;
        case "download:done":
        case "download:error":
          setProgress((p) => {
            const next = { ...p };
            delete next[evt.modelId];
            return next;
          });
          void refreshModels();
          break;
        case "engine:status":
          setEngineStatus(evt.status);
          if (evt.status === "ready") void refreshModels().then(refreshProviders);
          break;
        case "agent:message":
          mergePersistedMessage(evt.message);
          break;
        case "task:updated":
          setTasks((ts) => {
            const i = ts.findIndex((t) => t.id === evt.task.id);
            if (i === -1) return [evt.task, ...ts];
            const next = [...ts];
            next[i] = evt.task;
            return next;
          });
          break;
        case "chat:saved":
          setSessions((ss) => {
            const i = ss.findIndex((s) => s.id === evt.session.id);
            if (i === -1) return [evt.session, ...ss];
            const next = [...ss];
            next[i] = evt.session;
            return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          });
          break;
        case "chat:deleted":
          setSessions((ss) => ss.filter((s) => s.id !== evt.sessionId));
          break;
        case "note:created":
          setNotesRefreshKey((k) => k + 1);
          break;
        case "provider:updated":
          setProviders(evt.providers);
          break;
      }
    });
  }, [mergePersistedMessage, refreshModels, refreshProviders]);

  // ---- Actions ---------------------------------------------------------------
  const agentStatus = useMemo<Record<CrewAgent, "idle" | "working">>(() => {
    const status: Record<CrewAgent, "idle" | "working"> = { coordinator: "idle", strategist: "idle", builder: "idle" };
    for (let i = feed.length - 1; i >= 0; i--) {
      const it = feed[i];
      if (it?.kind === "agent" && it.agent !== "system" && status[it.agent] === "idle") {
        if (it.status !== "done") status[it.agent] = "working";
      }
    }
    return status;
  }, [feed]);

  const newChat = useCallback(() => {
    setActiveSessionId(null);
    setFeed([]);
    setView("chat");
  }, []);

  const selectSession = useCallback(async (id: string) => {
    const { session } = await api.chat(id);
    setActiveSessionId(id);
    setView("chat");
    setFeed(
      session.messages.map<FeedItem>((m) =>
        m.role === "user"
          ? { kind: "user", text: m.content, ts: m.ts }
          : { kind: "agent", agent: m.agent ?? "system", text: m.content, status: "done", persisted: true, ts: m.ts },
      ),
    );
  }, []);

  const deleteSession = useCallback(
    (id: string) => {
      void api.deleteChat(id);
      if (id === activeSessionId) newChat();
    },
    [activeSessionId, newChat],
  );

  const send = useCallback(
    (prompt: string) => {
      setFeed((f) => [...f, { kind: "user", text: prompt, ts: now() }]);
      setRunning(true);
      void streamChat({ prompt, sessionId: activeSessionId ?? undefined }, (evt) => {
        switch (evt.type) {
          case "run:started":
            setActiveSessionId(evt.sessionId);
            break;
          case "agent:status":
            updateLiveAgent(evt.agent, (it) => ({ ...it, status: evt.status }));
            break;
          case "agent:token":
            updateLiveAgent(evt.agent, (it) => ({ ...it, status: "writing", text: it.text + evt.text }));
            break;
          case "agent:handoff":
            updateLiveAgent(evt.from, (it) => ({ ...it, status: "done" }));
            setFeed((f) => [...f, { kind: "handoff", from: evt.from, to: evt.to, summary: evt.summary, items: evt.items, ts: now() }]);
            break;
          case "run:done":
            setRunning(false);
            if (evt.outcome === "error") {
              setFeed((f) => [...f, { kind: "agent", agent: "system", text: `Run failed: ${evt.error ?? "unknown error"}`, status: "done", persisted: true, ts: now() }]);
            }
            break;
        }
      })
        .catch((e) => {
          setFeed((f) => [...f, { kind: "agent", agent: "system", text: String(e), status: "done", persisted: true, ts: now() }]);
        })
        .finally(() => setRunning(false));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSessionId],
  );

  const selectProvider = useCallback((id: ProviderId) => {
    void api.setProvider(id).then((r) => setProviders(r.providers));
  }, []);

  // ---- Render ---------------------------------------------------------------
  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-red-500">Failed to reach localcrew backend: {loadError}</p>
      </div>
    );
  }
  if (!hw || !settings || entered === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="animate-pulse text-zinc-400">Detecting hardware…</div>
      </div>
    );
  }

  if (!entered) {
    return (
      <Onboarding
        hw={hw}
        progress={progress}
        activating={engineStatus === "loading" || engineStatus === "preparing"}
        onDownload={(id) => void api.downloadModel(id)}
        onActivate={(id) => void api.switchModel(id)}
        onEnter={() => setEntered(true)}
        onUseApiKey={() => {
          setEntered(true);
          setSettingsOpen(true);
        }}
      />
    );
  }

  return (
    <>
      <Workspace
        hw={hw}
        providers={providers}
        sessions={sessions}
        activeSessionId={activeSessionId}
        feed={feed}
        running={running}
        view={view}
        railCollapsed={railCollapsed}
        dark={dark}
        tasks={tasks}
        progress={progress}
        engineStatus={engineStatus}
        notesRefreshKey={notesRefreshKey}
        agentStatus={agentStatus}
        onNav={setView}
        onNewChat={newChat}
        onSelectSession={(id) => void selectSession(id)}
        onDeleteSession={deleteSession}
        onToggleRail={() => setRailCollapsed((c) => !c)}
        onToggleDark={() => setDark((d) => !d)}
        onSelectProvider={selectProvider}
        onSwitchModel={(id) => void api.switchModel(id)}
        onDownloadModel={(id) => void api.downloadModel(id)}
        onUnloadModel={() => void api.unloadModel()}
        onOpenSettings={() => setSettingsOpen(true)}
        onSend={send}
        onBackToOnboarding={() => setEntered(false)}
      />
      {settingsOpen && (
        <SettingsModal
          settings={settings}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            void api.settings().then(setSettings);
            void refreshProviders();
          }}
        />
      )}
    </>
  );
}
