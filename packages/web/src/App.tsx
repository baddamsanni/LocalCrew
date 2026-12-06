import { useCallback, useEffect, useRef, useState } from "react";
import { api, onServerEvent, streamChat } from "./api";
import type { NavView } from "./components/Rail";
import { Onboarding } from "./components/Onboarding";
import { SettingsModal } from "./components/SettingsModal";
import { Workspace } from "./components/Workspace";
import type {
  AppSettings,
  BoardMission,
  BoardSnapshot,
  BoardTask,
  BuilderAgent,
  BuilderPresetInfo,
  ChatAgent,
  ChatSessionMeta,
  ConnectorState,
  DownloadProgress,
  EngineStatus,
  FeedItem,
  HardwareResponse,
  Mode,
  PreviewPayload,
  ProviderId,
  ProviderInfo,
  SubagentState,
  Task,
} from "./types";

const now = () => new Date().toISOString();

function toChatAgent(a: string): ChatAgent {
  return a === "assistant" || a === "builder" ? a : "system";
}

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
  const [runStatus, setRunStatus] = useState<string | null>(null);
  const [view, setView] = useState<NavView>("chat");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("idle");
  const [ramStats, setRamStats] = useState<import("./types").HardwareStats | null>(null);
  const [modelSettings, setModelSettings] = useState<Record<string, import("./types").ModelSettings>>({});
  const [ctxUsage, setCtxUsage] = useState<import("./types").ContextUsage | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [notesRefreshKey, setNotesRefreshKey] = useState(0);
  const [connectors, setConnectors] = useState<ConnectorState | null>(null);
  const [connectorsRefreshKey, setConnectorsRefreshKey] = useState(0);
  const [entered, setEntered] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("qa");
  // ---- Builder team board (durable studio state) ------------------------------
  const [builderBoard, setBuilderBoard] = useState<BoardSnapshot | null>(null);
  const [builderMissions, setBuilderMissions] = useState<BoardMission[]>([]);
  const [builderAgents, setBuilderAgents] = useState<BuilderAgent[]>([]);
  const [builderPresets, setBuilderPresets] = useState<BuilderPresetInfo[]>([]);
  const [teamPreset, setTeamPreset] = useState("dev-crew");
  const [teamBudget, setTeamBudget] = useState(0);
  /** Live teammate token stream per task id (cleared on teammate_done). */
  const [liveTaskOutput, setLiveTaskOutput] = useState<Record<string, string>>({});
  const [paneOpen, setPaneOpen] = useState(false);
  const [paneTab, setPaneTab] = useState<"agents" | "preview">("agents");
  const [subagents, setSubagents] = useState<SubagentState[]>([]);
  const [previews, setPreviews] = useState<PreviewPayload[]>([]);
  // Thinking & Actions drawer — open pref persists; the per-turn dismiss flag
  // stops auto-open re-opening a panel the user just closed.
  const [thinkingOpen, setThinkingOpen] = useState(() => localStorage.getItem("localcrew-thinking-panel") === "open");
  const thinkingDismissed = useRef(false);
  const [turnSteps, setTurnSteps] = useState<import("./types").ActionStep[]>([]);
  const [turnThinking, setTurnThinking] = useState("");
  // Monotonic feed ordering + run-scoped locks (sessionId/mode must not drift mid-turn).
  const seqRef = useRef(0);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const sessionRef = useRef<string | null>(null);
  const nextSeq = () => seqRef.current++;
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
  // Maps agent name → the live bubble's messageId for the CURRENT run only.
  // Reset per send() so a new turn can never mutate a previous turn's bubble.
  const liveMapRef = useRef<Map<ChatAgent, string>>(new Map());

  const updateLiveAgent = (
    agent: ChatAgent,
    fn: (item: Extract<FeedItem, { kind: "agent" }>) => Extract<FeedItem, { kind: "agent" }>,
  ) => {
    setFeed((items) => {
      const wanted = liveMapRef.current.get(agent);
      const i = items.findIndex((it) => it.kind === "agent" && it.agent === agent && it.id === wanted);
      if (i !== -1) {
        const next = [...items];
        next[i] = fn(items[i] as Extract<FeedItem, { kind: "agent" }>);
        return next;
      }
      const id = crypto.randomUUID();
      liveMapRef.current.set(agent, id);
      return [...items, fn({ kind: "agent", id, agent, text: "", status: "thinking", ts: now(), seq: nextSeq() })];
    });
  };

  const mergePersistedMessage = useCallback(
    (m: { agent: string; content: string; createdAt: string; sessionId?: string; messageId?: string }) => {
      // Ignore persisted messages belonging to a different chat session.
      if (m.sessionId && m.sessionId !== sessionRef.current) return;
      const agent = toChatAgent(m.agent);
      setFeed((items) => {
        // Dedupe by message id first, then by identical text (legacy events).
        if (m.messageId && items.some((it) => it.kind === "agent" && it.id === m.messageId)) return items;
        if (items.some((it) => it.kind === "agent" && it.agent === agent && it.text === m.content)) return items;
        // Match the live bubble for this run by its tracked id — never by position.
        const wanted = liveMapRef.current.get(agent);
        const i = items.findIndex((it) => it.kind === "agent" && it.agent === agent && it.id === wanted);
        if (i !== -1) {
          const it = items[i] as Extract<FeedItem, { kind: "agent" }>;
          const next = [...items];
          next[i] = { ...it, id: m.messageId ?? it.id, text: m.content, status: "done", activity: undefined, persisted: true };
          return next;
        }
        return [
          ...items,
          { kind: "agent", id: m.messageId, agent, text: m.content, status: "done", persisted: true, ts: m.createdAt, seq: nextSeq() },
        ];
      });
    },
    [],
  );

  // ---- Initial data --------------------------------------------------------
  useEffect(() => {
    Promise.all([
      api.hardware().then(setHw),
      api.providers().then((r) => setProviders(r.providers)),
      api.chats().then((r) => setSessions(r.sessions)),
      api.tasks().then((r) => setTasks(r.tasks)),
      api.settings().then(setSettings),
      api.modelSettings().then((r) => setModelSettings(r.settings)).catch(() => undefined),
      api.connectors().then(setConnectors).catch(() => undefined),
      api.builderPresets().then((r) => setBuilderPresets(r.presets)).catch(() => undefined),
      api.builderAgents().then((r) => setBuilderAgents(r.agents)).catch(() => undefined),
      api.builderMissions().then((r) => setBuilderMissions(r.missions)).catch(() => undefined),
    ])
      .then(() => setEntered((e) => e ?? false))
      .catch((e) => setLoadError(String(e)));
  }, []);

  useEffect(() => {
    if (entered !== false) return;
    const returning =
      hw?.cards.some((c) => c.downloaded) || settings?.openrouter.hasKey || sessions.length > 0;
    if (returning) setEntered(true);
  }, [entered, hw, settings, sessions]);

  // ---- Live RAM pill: poll every 4s ---------------------------------------
  useEffect(() => {
    const tick = () => void api.hardwareStats().then(setRamStats).catch(() => undefined);
    tick();
    const t = setInterval(tick, 4000);
    return () => clearInterval(t);
  }, []);

  // ---- Live context meter: poll while a session is open --------------------
  const refreshCtx = useCallback(() => {
    const sid = sessionRef.current;
    if (!sid) {
      setCtxUsage(null);
      return;
    }
    void api.contextUsage(sid).then(setCtxUsage).catch(() => setCtxUsage(null));
  }, []);

  useEffect(() => {
    refreshCtx();
    const t = setInterval(refreshCtx, 5000);
    return () => clearInterval(t);
  }, [activeSessionId, refreshCtx]);

  const compactCtx = useCallback(() => {
    const sid = sessionRef.current;
    if (!sid || compacting) return;
    setCompacting(true);
    void api
      .compactContext(sid)
      .then((r) => setCtxUsage(r.usage))
      .catch(() => undefined)
      .finally(() => setCompacting(false));
  }, [compacting]);

  // ---- Global SSE bus -------------------------------------------------------
  useEffect(() => {
    sessionRef.current = activeSessionId;
  }, [activeSessionId]);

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
          void api.hardwareStats().then(setRamStats).catch(() => undefined);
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
          if (evt.note.sessionId === activeSessionId) {
            setFeed((f) =>
              f.some((it) => it.kind === "note" && it.file === evt.note.file)
                ? f
                : [...f, { kind: "note", title: evt.note.title, file: evt.note.file, ts: now(), seq: nextSeq() }],
            );
          }
          break;
        case "provider:updated":
          setProviders(evt.providers);
          void api.hardwareStats().then(setRamStats).catch(() => undefined);
          break;
        case "approval:resolved":
          setFeed((f) =>
            f.map((it) =>
              it.kind === "approval" && it.id === evt.approvalId && !it.resolved
                ? { ...it, resolved: evt.approved ? ("approved" as const) : ("denied" as const) }
                : it,
            ),
          );
          break;
        case "connector:updated":
          setConnectors(evt.connectors);
          setConnectorsRefreshKey((k) => k + 1);
          break;
        case "builder:update":
          setBuilderBoard(evt.board);
          setBuilderMissions((ms) => {
            const i = ms.findIndex((m) => m.id === evt.board.mission.id);
            if (i === -1) return [evt.board.mission, ...ms];
            const next = [...ms];
            next[i] = evt.board.mission;
            return next;
          });
          break;
      }
    });
  }, [mergePersistedMessage, refreshModels, refreshProviders, activeSessionId]);

  // ---- Actions ---------------------------------------------------------------
  const newChat = useCallback(() => {
    if (runningRef.current) return; // never yank the view mid-run
    setActiveSessionId(null);
    setFeed([]);
    setSubagents([]);
    setPreviews([]);
    setPaneTab("agents");
    setPaneOpen(false);
    setRunStatus(null);
    setTurnSteps([]);
    setTurnThinking("");
    setView("chat");
    seqRef.current = 0;
  }, []);

  const selectSession = useCallback(async (id: string) => {
    if (runningRef.current) return; // never yank the view mid-run
    const { session } = await api.chat(id);
    setActiveSessionId(id);
    setMode(session.mode ?? "qa");
    setView("chat");
    setRunStatus(null);
    seqRef.current = session.messages.length;
    setFeed(
      session.messages.map<FeedItem>((m, idx) => {
        const seq = m.seq ?? idx;
        if (m.kind === "note") {
          return { kind: "note", title: m.content.replace(/^Note saved: /, ""), file: m.noteFile ?? "", ts: m.ts, seq };
        }
        if (m.role === "user")
          return { kind: "user", id: m.id, text: m.content, attachments: m.attachments, ts: m.ts, seq };
        return {
          kind: "agent",
          id: m.id,
          agent: toChatAgent(m.agent ?? "system"),
          text: m.content,
          status: "done",
          persisted: true,
          files: m.files,
          stopped: m.stopped,
          bossAlert: m.bossAlert,
          thinking: m.thinkingLog,
          steps: m.actionSteps,
          ts: m.ts,
          seq,
        };
      }),
    );
    // The drawer + pill show the latest turn that produced steps/thoughts.
    const lastWithLog = [...session.messages].reverse().find((m) => m.actionSteps?.length || m.thinkingLog);
    setTurnSteps(lastWithLog?.actionSteps ?? []);
    setTurnThinking(lastWithLog?.thinkingLog ?? "");
    const arts = session.artifacts ?? [];
    setSubagents(arts.map((a) => ({ name: a.name, title: a.title, output: a.output, status: "done" })));
    setPreviews([]);
    setPaneTab("agents");
    setPaneOpen(arts.length > 0);
  }, []);

  const deleteSession = useCallback(
    (id: string) => {
      void api.deleteChat(id);
      if (id === activeSessionId) newChat();
    },
    [activeSessionId, newChat],
  );

  const send = useCallback(
    (prompt: string, atts?: import("./types").UploadedAttachment[], modeOverride?: Mode) => {
      // Lock the session + mode for the whole request lifecycle — nothing
      // downstream may switch the active chat or flip the toggle mid-turn.
      // Skills pass modeOverride so the skill's declared mode wins this turn.
      if (modeOverride) setMode(modeOverride);
      const lockedSession = activeSessionId;
      const lockedMode = modeOverride ?? mode;
      sessionRef.current = lockedSession;
      runningRef.current = true;
      // Fresh id map for this run — tokens/persisted merges can only ever hit
      // this turn's bubble, never a previous one.
      liveMapRef.current = new Map();
      const ac = new AbortController();
      abortRef.current = ac;
      const userMessageId = crypto.randomUUID();
      const assistantMessageId = crypto.randomUUID();
      liveMapRef.current.set("assistant", assistantMessageId);
      setFeed((f) => [
        ...f,
        {
          kind: "user",
          id: userMessageId,
          text: prompt,
          attachments: atts?.map((a) => ({ id: a.attachmentId, filename: a.filename, sizeBytes: a.sizeBytes })),
          ts: now(),
          seq: nextSeq(),
        },
        { kind: "agent", id: assistantMessageId, agent: "assistant", text: "", status: "thinking", ts: now(), seq: nextSeq() },
      ]);
      setRunning(true);
      setRunStatus(null);
      // New turn: fresh drawer contents; the ✕ dismiss flag resets so the
      // panel may auto-open on this turn's first step.
      setTurnSteps([]);
      setTurnThinking("");
      thinkingDismissed.current = false;
      if (lockedMode === "builder") setSubagents([]);
      void streamChat(
        {
          prompt,
          sessionId: lockedSession ?? undefined,
          mode: lockedMode,
          attachmentIds: atts?.map((a) => a.attachmentId),
          teamPreset: lockedMode === "builder" ? teamPreset : undefined,
          tokenBudget: lockedMode === "builder" && teamBudget > 0 ? teamBudget : undefined,
        },
        (evt) => {
        switch (evt.type) {
          case "run:started":
            sessionRef.current = evt.sessionId;
            setActiveSessionId(evt.sessionId);
            break;
          case "run:status":
            setRunStatus(evt.label);
            updateLiveAgent("assistant", (it) => ({ ...it, activity: evt.label }));
            break;
          case "status":
            // Auto-open the drawer on the first real action — unless the user
            // explicitly dismissed it for this turn.
            if (!thinkingDismissed.current) setThinkingOpen(true);
            setTurnSteps((ss) => {
              const i = ss.findIndex((s) => s.stepId === evt.step.stepId);
              return i === -1 ? [...ss, evt.step] : ss.map((s, j) => (j === i ? evt.step : s));
            });
            updateLiveAgent(evt.agent ?? "assistant", (it) => {
              const i = (it.steps ?? []).findIndex((s) => s.stepId === evt.step.stepId);
              const steps = i === -1 ? [...(it.steps ?? []), evt.step] : (it.steps ?? []).map((s, j) => (j === i ? evt.step : s));
              return { ...it, steps };
            });
            break;
          case "thinking":
            if (!thinkingDismissed.current) setThinkingOpen(true);
            setTurnThinking((t) => t + evt.delta);
            updateLiveAgent(evt.agent ?? "assistant", (it) => ({ ...it, thinking: (it.thinking ?? "") + evt.delta }));
            break;
          case "agent:status":
            updateLiveAgent(evt.agent, (it) => ({
              ...it,
              status: evt.status,
              ...(evt.status === "done" ? { activity: undefined } : {}),
            }));
            break;
          case "agent:token":
            updateLiveAgent(evt.agent, (it) => ({ ...it, status: "writing", text: it.text + evt.text }));
            break;
          case "subagent_assigned":
            setPaneOpen(true); // open the workbench drawer on first real assignment
            setSubagents((ss) => {
              const i = ss.findIndex((s) => s.name === evt.subagent);
              const entry: SubagentState = { name: evt.subagent, title: evt.title, status: "queued", output: "" };
              return i === -1 ? [...ss, entry] : ss.map((s, j) => (j === i ? entry : s));
            });
            break;
          case "subagent_chunk":
            setSubagents((ss) =>
              ss.map((s) => (s.name === evt.subagent ? { ...s, status: "working", output: s.output + evt.text } : s)),
            );
            break;
          case "subagent_done":
            setSubagents((ss) => ss.map((s) => (s.name === evt.subagent ? { ...s, status: "done" } : s)));
            break;
          case "approval_required":
            setFeed((f) => [
              ...f,
              {
                kind: "approval",
                id: evt.approval.id,
                tool: evt.approval.tool,
                summary: evt.approval.summary,
                detail: evt.approval.detail,
                ts: now(),
                seq: nextSeq(),
              },
            ]);
            updateLiveAgent("assistant", (it) => ({ ...it, activity: "Waiting for your approval…" }));
            break;
          case "preview":
            setPreviews((ps) => [...ps, evt.preview]);
            setPaneTab("preview");
            setPaneOpen(true);
            break;
          case "file_ready":
            updateLiveAgent("assistant", (it) => ({ ...it, files: [...(it.files ?? []), evt.file] }));
            break;
          case "boss_alert": {
            // Attach the alert under the current/last assistant bubble and
            // ping the desktop when the tab is in the background.
            setFeed((f) => {
              if (f.some((x) => x.kind === "agent" && x.bossAlert)) return f;
              const idx = [...f].reverse().findIndex((x) => x.kind === "agent");
              if (idx === -1) return f;
              const at = f.length - 1 - idx;
              const item = f[at];
              return item.kind === "agent" ? [...f.slice(0, at), { ...item, bossAlert: evt.alert }, ...f.slice(at + 1)] : f;
            });
            if (
              document.hidden &&
              localStorage.getItem("localcrew-boss-notifications") !== "off" &&
              typeof Notification !== "undefined" &&
              Notification.permission === "granted"
            ) {
              try {
                new Notification("LocalCrew: Boss, there's a problem", { body: evt.alert.headline, tag: evt.alert.ts });
              } catch {
                /* notification construction can fail headless */
              }
            }
            break;
          }
          case "board_update":
            setBuilderBoard(evt.board);
            setPaneOpen(true);
            setBuilderMissions((ms) => {
              const i = ms.findIndex((m) => m.id === evt.board.mission.id);
              if (i === -1) return [evt.board.mission, ...ms];
              const next = [...ms];
              next[i] = evt.board.mission;
              return next;
            });
            break;
          case "memory_write":
            // Memory tab stays live — pull the freshest snapshot.
            void api.builderBoard(evt.missionId).then((r) => setBuilderBoard(r.board)).catch(() => undefined);
            break;
          case "teammate_chunk":
            setLiveTaskOutput((m) => ({ ...m, [evt.taskId]: (m[evt.taskId] ?? "") + evt.text }));
            break;
          case "teammate_done":
            setLiveTaskOutput((m) => {
              const next = { ...m };
              delete next[evt.taskId];
              return next;
            });
            break;
          case "agent_handoff":
          case "verification_result":
            break; // board_update carries the authoritative state
          case "run:done":
            setRunning(false);
            setRunStatus(null);
            setLiveTaskOutput({});
            if (lockedMode === "builder") void api.builderMissions().then((r) => setBuilderMissions(r.missions)).catch(() => undefined);
            // Drop live bubbles that ended with no text (e.g. builder's plan turn).
            setFeed((f) => f.filter((it) => !(it.kind === "agent" && !it.persisted && it.text.trim() === "")));
            if (evt.outcome === "error") {
              const text = `Run failed: ${evt.error ?? "unknown error"}`;
              setFeed((f) =>
                f.some((it) => it.kind === "agent" && it.text === text)
                  ? f
                  : [...f, { kind: "agent", agent: "system", text, status: "done", persisted: true, ts: now(), seq: nextSeq() }],
              );
            }
            break;
        }
        },
        ac.signal,
      )
        .catch((e) => {
          if (ac.signal.aborted) return; // user pressed Stop — partial reply stays
          setFeed((f) => [...f, { kind: "agent", agent: "system", text: String(e), status: "done", persisted: true, ts: now(), seq: nextSeq() }]);
        })
        .finally(() => {
          abortRef.current = null;
          runningRef.current = false;
          setRunning(false);
          setRunStatus(null);
          refreshCtx();
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSessionId, mode, teamPreset, teamBudget],
  );

  /** Stop (■) — aborts the fetch; backend close-event aborts the model too. */
  const stop = useCallback(() => {
    abortRef.current?.abort();
    updateLiveAgent("assistant", (it) => ({ ...it, status: "done", activity: undefined, stopped: true }));
    setRunning(false);
    setRunStatus(null);
  }, []);

  /** Boss Alert recovery buttons: Continue / Compact & Retry / Retry. */
  const bossRecover = useCallback(
    (action: "continue" | "retry" | "compact_and_retry") => {
      const lastUser = [...feed].reverse().find((x): x is Extract<FeedItem, { kind: "user" }> => x.kind === "user");
      if (action === "continue") {
        send("Please continue exactly where you stopped — pick up mid-thought and finish the task without restarting.");
      } else if (lastUser) {
        const prefix =
          action === "compact_and_retry"
            ? "(Context was compacted for this retry — focus on the essential ask) "
            : "";
        send(`${prefix}${lastUser.text}`);
      } else {
        send("Please retry the last task.");
      }
    },
    [feed, send],
  );

  /** Thinking drawer toggle — persists the open pref; closing marks the
   * current turn dismissed so auto-open won't re-pop it mid-run. */
  const toggleThinking = useCallback((open: boolean) => {
    setThinkingOpen(open);
    localStorage.setItem("localcrew-thinking-panel", open ? "open" : "closed");
    thinkingDismissed.current = !open;
  }, []);

  const respondApproval = useCallback((id: string, approved: boolean) => {
    // Optimistic mark; the approval:resolved bus event confirms it.
    setFeed((f) =>
      f.map((it) =>
        it.kind === "approval" && it.id === id ? { ...it, resolved: approved ? ("approved" as const) : ("denied" as const) } : it,
      ),
    );
    void api.respondApproval(id, approved).catch(() =>
      setFeed((f) => f.map((it) => (it.kind === "approval" && it.id === id ? { ...it, resolved: undefined } : it))),
    );
  }, []);

  const openFile = useCallback((path: string) => {
    void api.openSystemPath(path).catch(() => undefined);
  }, []);

  const uploadAttachment = useCallback((file: File) => api.uploadFile(file), []);

  const viewDiff = useCallback((file: import("./types").FileCard) => {
    const isPdf = file.filename.toLowerCase().endsWith(".pdf") && (file.beforeUrl || file.afterUrl);
    setPreviews((ps) => [
      ...ps,
      {
        kind: isPdf ? "pdf-diff" : "docx-diff",
        title: file.filename,
        beforeText: file.beforeText ?? "",
        afterText: file.afterText ?? "",
        beforeUrl: file.beforeUrl,
        afterUrl: file.afterUrl,
        mode: file.mode,
      },
    ]);
    setPaneTab("preview");
    setPaneOpen(true);
  }, []);

  // ---- Builder board actions ---------------------------------------------------
  const overrideBuilderTask = useCallback((taskId: string, action: "retry" | "approve" | "override") => {
    void api.overrideBuilderTask(taskId, action).then((r) => {
      if (r.board) setBuilderBoard(r.board);
      // Retry puts the card back in backlog — auto-resume the mission so it keeps moving.
      if (action === "retry") {
        const missionId = r.task.missionId;
        void api.resumeBuilderMission(missionId).catch(() => undefined);
      }
    }).catch(() => undefined);
  }, []);

  const resumeBuilderMission = useCallback((missionId: string) => {
    void api.resumeBuilderMission(missionId, teamBudget > 0 ? teamBudget : undefined).catch(() => undefined);
    void api.builderBoard(missionId).then((r) => setBuilderBoard(r.board)).catch(() => undefined);
  }, [teamBudget]);

  const selectBuilderMission = useCallback((missionId: string) => {
    void api.builderBoard(missionId).then((r) => {
      setBuilderBoard(r.board);
      setPaneOpen(true);
    }).catch(() => undefined);
  }, []);

  const saveBuilderAgent = useCallback(async (agentId: string, prompt: string) => {
    await api.saveBuilderAgent(agentId, prompt);
    const r = await api.builderAgents();
    setBuilderAgents(r.agents);
  }, []);

  const restoreBackup = useCallback((path: string, backup?: string) => {
    void api.restoreDocx({ path, backup }).then(() => {
      setPreviews((ps) => ps.map((p) => (p.path === path ? { ...p, title: `${p.title ?? "File"} (restored)` } : p)));
    }).catch(() => undefined);
  }, []);

  const selectProvider = useCallback((id: ProviderId) => {
    void api.setProvider(id).then((r) => setProviders(r.providers));
  }, []);

  const saveCloud = useCallback(
    (patch: { openrouterService?: string; openrouterModel?: string; openrouterModelAdd?: string }) => {
      void api.saveSettings(patch).then(() => {
        void api.settings().then(setSettings);
        void refreshProviders();
      });
    },
    [refreshProviders],
  );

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
        ram={ramStats}
        ctxUsage={ctxUsage}
        compacting={compacting}
        providers={providers}
        sessions={sessions}
        activeSessionId={activeSessionId}
        feed={feed}
        running={running}
        runStatus={runStatus}
        view={view}
        railCollapsed={railCollapsed}
        dark={dark}
        tasks={tasks}
        progress={progress}
        engineStatus={engineStatus}
        notesRefreshKey={notesRefreshKey}
        connectorsActive={Boolean(
          connectors?.telegram.enabled || connectors?.localMac.active || connectors?.webBrowser.enabled,
        )}
        connectorsRefreshKey={connectorsRefreshKey}
        mode={mode}
        paneOpen={paneOpen}
        paneTab={paneTab}
        subagents={subagents}
        previews={previews}
        builder={{
          board: builderBoard,
          missions: builderMissions,
          agents: builderAgents,
          presets: builderPresets,
          teamPreset,
          teamBudget,
          liveOutput: liveTaskOutput,
          onTeamPreset: setTeamPreset,
          onTeamBudget: setTeamBudget,
          onOverrideTask: overrideBuilderTask,
          onResumeMission: resumeBuilderMission,
          onSelectMission: selectBuilderMission,
          onSaveAgent: saveBuilderAgent,
        }}
        thinkingOpen={thinkingOpen}
        turnSteps={turnSteps}
        turnThinking={turnThinking}
        onToggleThinking={toggleThinking}
        cloud={{
          service: settings.openrouter.service,
          model: settings.openrouter.model,
          models: settings.openrouter.models,
          hasKey: settings.openrouter.hasKey,
        }}
        onModeChange={setMode}
        onTogglePane={() => setPaneOpen((o) => !o)}
        onPaneTab={setPaneTab}
        onOpenFile={openFile}
        onRestoreBackup={restoreBackup}
        onRespondApproval={respondApproval}
        onNav={setView}
        onNewChat={newChat}
        onSelectSession={(id) => void selectSession(id)}
        onDeleteSession={deleteSession}
        onToggleRail={() => setRailCollapsed((c) => !c)}
        onToggleDark={() => setDark((d) => !d)}
        onSelectProvider={selectProvider}
        onSaveCloud={saveCloud}
        onSwitchModel={(id) => void api.switchModel(id)}
        onDownloadModel={(id) => void api.downloadModel(id)}
        onUnloadModel={() => void api.unloadModel()}
        onOpenSettings={() => setSettingsOpen(true)}
        modelSettings={modelSettings}
        onSaveModelSettings={(modelId, patch) =>
          void api
            .saveModelSettings(modelId, patch)
            .then(() => api.modelSettings())
            .then((r) => setModelSettings(r.settings))
            .then(refreshCtx)
            .catch(() => undefined)
        }
        onReloadModel={(id) => void api.switchModel(id, true)}
        onRegisterModel={(input) =>
          void api
            .registerLocalModel(input)
            .then(refreshModels)
            .catch(() => undefined)
        }
        onRemoveModel={(id) =>
          void api
            .removeLocalModel(id)
            .then(refreshModels)
            .catch(() => undefined)
        }
        onSend={send}
        onBossRecover={bossRecover}
        onStop={stop}
        onUpload={uploadAttachment}
        onViewDiff={viewDiff}
        onCompact={compactCtx}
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
