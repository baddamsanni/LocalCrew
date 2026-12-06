import {
  BadgeCheck,
  Brain,
  CheckCircle2,
  CircleDashed,
  ClipboardList,
  Database,
  FileDiff,
  KanbanSquare,
  Loader2,
  MessageSquare,
  PauseCircle,
  Play,
  RotateCcw,
  Save,
  SkipForward,
  Users,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { md } from "../markdown";
import type {
  ActionStep,
  BoardAssignee,
  BoardSnapshot,
  BoardTask,
  BoardTaskStatus,
  BuilderAgent,
  BuilderPresetInfo,
  PreviewPayload,
} from "../types";
import { PreviewCard } from "./SubagentPanel";

// ---- Status → column mapping -------------------------------------------------

const COLUMNS: Array<{ id: BoardTaskStatus; label: string; tone: string }> = [
  { id: "needs_you", label: "Needs You", tone: "border-rose-300 bg-rose-50/60 dark:border-rose-500/30 dark:bg-rose-500/5" },
  { id: "backlog", label: "Backlog", tone: "border-zinc-200 bg-zinc-50/60 dark:border-zinc-700 dark:bg-zinc-800/30" },
  { id: "in_progress", label: "In Progress", tone: "border-indigo-300 bg-indigo-50/60 dark:border-indigo-500/30 dark:bg-indigo-500/5" },
  { id: "review", label: "Review", tone: "border-amber-300 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/5" },
  { id: "done", label: "Done", tone: "border-emerald-300 bg-emerald-50/60 dark:border-emerald-500/30 dark:bg-emerald-500/5" },
];

/** failed cards surface in Needs You — they need a human decision too. */
const columnOf = (t: BoardTask): BoardTaskStatus => (t.status === "failed" ? "needs_you" : t.status);

const ASSIGNEE_BADGE: Record<BoardAssignee, string> = {
  lead: "bg-amber-500/10 text-amber-600 dark:text-amber-300",
  researcher: "bg-sky-500/10 text-sky-600 dark:text-sky-300",
  builder: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300",
  reviewer: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
};

const STATUS_ICON: Record<BoardTaskStatus, typeof CircleDashed> = {
  needs_you: PauseCircle,
  backlog: CircleDashed,
  in_progress: Loader2,
  review: BadgeCheck,
  done: CheckCircle2,
  failed: X,
};

// ---- Task card ----------------------------------------------------------------

function TaskCard({
  task,
  agentLabel,
  liveOutput,
  onOverride,
}: {
  task: BoardTask;
  agentLabel?: string;
  liveOutput?: string;
  onOverride: (taskId: string, action: "retry" | "approve" | "override") => void;
}) {
  const Icon = STATUS_ICON[task.status];
  const needsYou = task.status === "needs_you" || task.status === "failed";
  return (
    <div
      className={`rounded-lg border p-2 shadow-sm ${
        needsYou
          ? "border-rose-300 bg-white dark:border-rose-500/40 dark:bg-zinc-900"
          : "border-zinc-200 bg-white dark:border-zinc-700 dark:bg-zinc-900/60"
      }`}
    >
      <div className="flex items-start justify-between gap-1.5">
        <p className="text-[11.5px] font-medium leading-snug">{task.title}</p>
        <Icon size={12} className={`mt-0.5 shrink-0 ${task.status === "in_progress" ? "animate-spin text-indigo-500" : task.status === "done" ? "text-emerald-500" : needsYou ? "text-rose-500" : "text-zinc-400"}`} />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span className={`rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${ASSIGNEE_BADGE[task.assignee]}`}>
          {agentLabel ?? task.assignee}
        </span>
        {task.depth > 1 && <span className="text-[9px] text-zinc-400">d{task.depth}</span>}
        {task.verifyCmd && <span className="text-[9px] text-zinc-400" title={task.verifyCmd}>verify⌘</span>}
        {task.claimedBy && <span className="truncate text-[9px] text-zinc-400">→ {task.claimedBy}</span>}
      </div>
      {task.status === "in_progress" && liveOutput && (
        <p className="mt-1.5 line-clamp-3 rounded bg-zinc-50 px-1.5 py-1 font-mono text-[9.5px] leading-snug text-zinc-500 dark:bg-zinc-800/60 dark:text-zinc-400">
          {liveOutput.slice(-240)}
        </p>
      )}
      {task.outputSummary && task.status !== "in_progress" && (
        <p className="mt-1.5 line-clamp-3 text-[10px] leading-snug text-zinc-500 dark:text-zinc-400">{task.outputSummary}</p>
      )}
      {needsYou && task.verifyResult && (
        <p className="mt-1.5 rounded bg-rose-50 px-1.5 py-1 text-[9.5px] leading-snug text-rose-600 dark:bg-rose-500/10 dark:text-rose-300">
          {task.verifyResult}
        </p>
      )}
      {needsYou && (
        <div className="mt-2 flex gap-1">
          <button
            onClick={() => onOverride(task.id, "retry")}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-zinc-200 px-1.5 py-1 text-[9.5px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <RotateCcw size={10} /> Retry
          </button>
          <button
            onClick={() => onOverride(task.id, "approve")}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-emerald-300 px-1.5 py-1 text-[9.5px] font-medium text-emerald-600 hover:bg-emerald-50 dark:border-emerald-500/40 dark:text-emerald-300 dark:hover:bg-emerald-500/10"
          >
            <BadgeCheck size={10} /> Approve
          </button>
          <button
            onClick={() => onOverride(task.id, "override")}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-amber-300 px-1.5 py-1 text-[9.5px] font-medium text-amber-600 hover:bg-amber-50 dark:border-amber-500/40 dark:text-amber-300 dark:hover:bg-amber-500/10"
          >
            <SkipForward size={10} /> Override
          </button>
        </div>
      )}
    </div>
  );
}

// ---- Board tab -----------------------------------------------------------------

function BoardTab({
  board,
  missions,
  agentLabel,
  liveOutput,
  running,
  onOverride,
  onResume,
  onSelectMission,
}: {
  board: BoardSnapshot | null;
  missions: { id: string; title: string; status: string }[];
  agentLabel: (id: string | null | undefined) => string | undefined;
  liveOutput: Record<string, string>;
  running: boolean;
  onOverride: (taskId: string, action: "retry" | "approve" | "override") => void;
  onResume: (missionId: string) => void;
  onSelectMission: (missionId: string) => void;
}) {
  if (!board) {
    return (
      <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-1">
        <p className="px-1 text-[10px] text-zinc-500">No active mission — past missions:</p>
        {missions.length === 0 && <p className="px-1 text-[11px] italic text-zinc-400">Send a prompt in Builder mode to spin up a team.</p>}
        {missions.map((m) => (
          <button
            key={m.id}
            onClick={() => onSelectMission(m.id)}
            className="flex items-center justify-between rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-left text-[11px] hover:border-indigo-300 dark:border-zinc-800 dark:bg-zinc-900/60"
          >
            <span className="truncate font-medium">{m.title}</span>
            <span className="ml-2 shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[9px] text-zinc-500 dark:bg-zinc-800">{m.status}</span>
          </button>
        ))}
      </div>
    );
  }

  const { mission, tasks } = board;
  const budgetPct = mission.tokenBudget > 0 ? Math.min(1, mission.tokensUsed / mission.tokenBudget) : 0;
  const resumable = !running && (mission.status === "paused" || mission.status === "needs_you" || mission.status === "failed");

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="rounded-xl border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900/60">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-xs font-semibold">{mission.title}</p>
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-[9px] font-semibold uppercase ${
            mission.status === "done" ? "bg-emerald-500/10 text-emerald-600" :
            mission.status === "needs_you" ? "bg-rose-500/10 text-rose-600" :
            mission.status === "paused" ? "bg-amber-500/10 text-amber-600" :
            "bg-indigo-500/10 text-indigo-600"
          }`}>
            {mission.status.replace("_", " ")}
          </span>
        </div>
        <p className="mt-0.5 text-[10px] text-zinc-400">
          {tasks.filter((t) => t.status === "done").length}/{tasks.length} cards done
          {mission.tokenBudget > 0 && ` · ${mission.tokensUsed.toLocaleString()}/${mission.tokenBudget.toLocaleString()} tokens`}
        </p>
        {mission.tokenBudget > 0 && (
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
            <div className={`h-full rounded-full ${budgetPct >= 1 ? "bg-rose-500" : budgetPct >= 0.8 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${budgetPct * 100}%` }} />
          </div>
        )}
        {resumable && (
          <button
            onClick={() => onResume(mission.id)}
            className="mt-2 flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[10.5px] font-medium text-white hover:bg-indigo-500"
          >
            <Play size={11} /> Resume mission
          </button>
        )}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-5 gap-1.5 overflow-x-auto">
        {COLUMNS.map((col) => {
          const cards = tasks.filter((t) => columnOf(t) === col.id);
          return (
            <div key={col.id} className={`flex min-h-0 flex-col rounded-lg border ${col.tone}`}>
              <p className="flex items-center justify-between px-2 py-1.5 text-[9.5px] font-semibold uppercase tracking-wide text-zinc-500">
                {col.label}
                <span className="rounded-full bg-zinc-200/70 px-1.5 text-[9px] dark:bg-zinc-700/70">{cards.length}</span>
              </p>
              <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5">
                {cards.map((t) => (
                  <TaskCard key={t.id} task={t} agentLabel={agentLabel(t.claimedBy)} liveOutput={liveOutput[t.id]} onOverride={onOverride} />
                ))}
                {cards.length === 0 && <div className="flex-1" />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Memory tab -----------------------------------------------------------------

function MemoryTab({ board }: { board: BoardSnapshot | null }) {
  if (!board) return <EmptyHint text="Team memory appears once a mission is running — shared facts, constraints and decisions written by the squad." />;
  const goal = board.memory.find((m) => m.key === "goal");
  const constraints = board.memory.find((m) => m.key === "constraints");
  const rest = board.memory.filter((m) => m.key !== "goal" && m.key !== "constraints");
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1">
      {goal && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 px-3 py-2 dark:border-indigo-500/30 dark:bg-indigo-500/5">
          <p className="text-[9.5px] font-semibold uppercase tracking-wide text-indigo-500">Mission goal</p>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-700 dark:text-zinc-300">{goal.value}</p>
        </div>
      )}
      {constraints && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2 dark:border-amber-500/30 dark:bg-amber-500/5">
          <p className="text-[9.5px] font-semibold uppercase tracking-wide text-amber-600">Constraints</p>
          <p className="mt-0.5 whitespace-pre-wrap text-[11px] leading-snug text-zinc-700 dark:text-zinc-300">{constraints.value}</p>
        </div>
      )}
      {rest.length === 0 && !constraints ? (
        <EmptyHint text="No shared memories yet — teammates write facts here via write_team_memory." />
      ) : (
        rest.map((m) => (
          <div key={m.id} className="rounded-xl border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900/60">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10.5px] font-semibold text-indigo-600 dark:text-indigo-300">{m.key}</p>
              <p className="shrink-0 text-[9px] text-zinc-400">{m.authorAgent} · {new Date(m.createdAt).toLocaleTimeString()}</p>
            </div>
            <p className="mt-1 whitespace-pre-wrap text-[11px] leading-snug text-zinc-600 dark:text-zinc-400">{m.value}</p>
          </div>
        ))
      )}
    </div>
  );
}

function EmptyHint({ text }: { text: string }) {
  return (
    <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 p-4 text-center text-[11px] text-zinc-400 dark:border-zinc-700 dark:text-zinc-600">
      {text}
    </div>
  );
}

// ---- Teammates tab ---------------------------------------------------------------

function AgentChat({ agent, onClose }: { agent: BuilderAgent; onClose: () => void }) {
  const [msgs, setMsgs] = useState<Array<{ role: "user" | "agent"; text: string }>>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), [msgs]);

  const send = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft("");
    setMsgs((m) => [...m, { role: "user", text }]);
    setBusy(true);
    try {
      const r = await api.chatBuilderAgent(agent.id, text);
      setMsgs((m) => [...m, { role: "agent", text: r.reply }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: "agent", text: `Error: ${e instanceof Error ? e.message : String(e)}` }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 flex min-h-0 flex-1 flex-col rounded-lg border border-indigo-200 bg-indigo-50/40 dark:border-indigo-500/30 dark:bg-indigo-500/5">
      <div className="flex items-center justify-between border-b border-indigo-100 px-2.5 py-1.5 dark:border-indigo-500/20">
        <p className="text-[10px] font-semibold text-indigo-600 dark:text-indigo-300">1-on-1 with {agent.label}</p>
        <button onClick={onClose} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800"><X size={12} /></button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2">
        {msgs.length === 0 && <p className="text-[10px] italic text-zinc-400">Ask {agent.label} anything about its role.</p>}
        {msgs.map((m, i) => (
          <div key={i} className={`max-w-[85%] rounded-lg px-2 py-1.5 text-[10.5px] leading-snug ${m.role === "user" ? "self-end bg-indigo-600 text-white" : "self-start bg-white text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"}`}>
            {m.text}
          </div>
        ))}
        {busy && <p className="text-[10px] italic text-zinc-400">{agent.label} is thinking…</p>}
        <div ref={endRef} />
      </div>
      <div className="flex gap-1.5 border-t border-indigo-100 p-1.5 dark:border-indigo-500/20">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void send()}
          placeholder={`Message ${agent.label}…`}
          className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[10.5px] outline-none focus:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900"
        />
        <button onClick={() => void send()} disabled={busy || !draft.trim()} className="rounded-md bg-indigo-600 px-2 py-1 text-[10.5px] text-white disabled:opacity-40">
          Send
        </button>
      </div>
    </div>
  );
}

function AgentCard({
  agent,
  status,
  board,
  onSave,
}: {
  agent: BuilderAgent;
  status: "working" | "idle";
  board: BoardSnapshot | null;
  onSave: (agentId: string, prompt: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [prompt, setPrompt] = useState(agent.systemPrompt);
  const [chatOpen, setChatOpen] = useState(false);
  const [saved, setSaved] = useState(false);

  // Live task context for this agent on the active board.
  const activeTasks = (board?.tasks ?? []).filter((t) => t.claimedBy === agent.id || (t.assignee === agent.role && (t.status === "in_progress" || t.status === "review")));

  return (
    <div className="rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-100 px-3 py-2 dark:border-zinc-800/70">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${ASSIGNEE_BADGE[agent.role]}`}>
            <Users size={13} />
          </span>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold">{agent.label}</p>
            <p className="truncate text-[10px] text-zinc-400">{agent.blurb}</p>
          </div>
        </div>
        <span className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[9.5px] font-medium ${status === "working" ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" : "bg-zinc-500/10 text-zinc-500"}`}>
          {status === "working" ? <Loader2 size={10} className="animate-spin" /> : <CircleDashed size={10} />}
          {status === "working" ? "Working" : "Idle"}
        </span>
      </div>
      <div className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {agent.tools.slice(0, 6).map((t) => (
            <span key={t} className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[8.5px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">{t}</span>
          ))}
          {agent.tools.length > 6 && <span className="text-[8.5px] text-zinc-400">+{agent.tools.length - 6}</span>}
        </div>
        {activeTasks.length > 0 && (
          <p className="mt-1.5 truncate text-[9.5px] text-indigo-500">On: {activeTasks.map((t) => t.title).join(" · ")}</p>
        )}
        {editing ? (
          <div className="mt-2">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={5}
              className="w-full resize-y rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5 font-mono text-[10px] leading-snug outline-none focus:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-950"
            />
            <div className="mt-1 flex gap-1.5">
              <button
                onClick={() => {
                  void onSave(agent.id, prompt).then(() => { setEditing(false); setSaved(true); setTimeout(() => setSaved(false), 1500); });
                }}
                className="flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[10px] font-medium text-white hover:bg-indigo-500"
              >
                <Save size={10} /> {saved ? "Saved!" : "Save prompt"}
              </button>
              <button onClick={() => { setEditing(false); setPrompt(agent.systemPrompt); }} className="rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                Cancel
              </button>
              {agent.custom && (
                <button
                  onClick={() => { setPrompt(agent.defaultPrompt ?? agent.systemPrompt); }}
                  className="ml-auto rounded-md px-2 py-1 text-[10px] text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-500/10"
                  title="Reset to preset default"
                >
                  Reset to default
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-2">
            <p className="line-clamp-3 text-[10px] leading-snug text-zinc-500 dark:text-zinc-400">{agent.systemPrompt}</p>
            <div className="mt-1.5 flex gap-1.5">
              <button onClick={() => setEditing(true)} className="rounded-md border border-zinc-200 px-2 py-1 text-[10px] text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800">
                Edit prompt
              </button>
              <button
                onClick={() => setChatOpen((o) => !o)}
                className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] ${chatOpen ? "border-indigo-300 bg-indigo-50 text-indigo-600 dark:border-indigo-500/40 dark:bg-indigo-500/10 dark:text-indigo-300" : "border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"}`}
              >
                <MessageSquare size={10} /> Chat 1-on-1
              </button>
            </div>
          </div>
        )}
        {chatOpen && <AgentChat agent={agent} onClose={() => setChatOpen(false)} />}
      </div>
    </div>
  );
}

function TeammatesTab({
  board,
  agents,
  onSave,
}: {
  board: BoardSnapshot | null;
  agents: BuilderAgent[];
  onSave: (agentId: string, prompt: string) => Promise<void>;
}) {
  if (!board) return <EmptyHint text="Teammate cards appear once a mission selects a team preset." />;
  const presetId = board.mission.teamPreset;
  const team = agents.filter((a) => a.presetId === presetId);
  const shown = team.length ? team : agents;
  return (
    <div className="grid min-h-0 flex-1 auto-rows-min grid-cols-1 gap-2 overflow-y-auto p-1 xl:grid-cols-2">
      {shown.map((a) => {
        const working = (board.tasks ?? []).some((t) => t.claimedBy === a.id && t.status === "in_progress");
        return <AgentCard key={a.id} agent={a} status={working ? "working" : "idle"} board={board} onSave={onSave} />;
      })}
    </div>
  );
}

// ---- Thinking tab ---------------------------------------------------------------

function ThinkingTab({ steps, thinking, running }: { steps: ActionStep[]; thinking: string; running: boolean }) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), [steps.length, thinking.length]);
  if (!steps.length && !thinking) return <EmptyHint text="Live reasoning and tool steps stream here while the squad works." />;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1">
      {steps.map((s) => (
        <div key={s.stepId} className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 dark:border-zinc-800 dark:bg-zinc-900/60">
          {s.state === "running" ? <Loader2 size={12} className="mt-0.5 animate-spin text-indigo-500" /> : s.state === "error" ? <X size={12} className="mt-0.5 text-rose-500" /> : <CheckCircle2 size={12} className="mt-0.5 text-emerald-500" />}
          <div className="min-w-0">
            <p className="text-[10.5px] font-medium text-zinc-700 dark:text-zinc-300">{s.title}</p>
            {s.detail && <p className="truncate text-[9.5px] text-zinc-400">{s.detail}</p>}
          </div>
        </div>
      ))}
      {thinking && (
        <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 dark:border-zinc-800 dark:bg-zinc-900/40">
          <p className="mb-1 flex items-center gap-1 text-[9px] font-semibold uppercase tracking-wide text-zinc-400"><Brain size={9} /> Reasoning</p>
          <pre className="whitespace-pre-wrap font-sans text-[10.5px] leading-relaxed text-zinc-600 dark:text-zinc-400">{thinking.slice(-4000)}{running && <span className="ml-0.5 inline-block h-3 w-1 animate-pulse bg-zinc-400" />}</pre>
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}

// ---- Panel ------------------------------------------------------------------------

type BuilderTab = "board" | "thinking" | "memory" | "teammates" | "preview";

export function BuilderPanel({
  board,
  missions,
  agents,
  liveOutput,
  previews,
  steps,
  thinking,
  running,
  onOverride,
  onResume,
  onSelectMission,
  onSaveAgent,
  onOpenFile,
  onRestore,
  onClosePane,
}: {
  board: BoardSnapshot | null;
  missions: { id: string; title: string; status: string }[];
  agents: BuilderAgent[];
  liveOutput: Record<string, string>;
  previews: PreviewPayload[];
  steps: ActionStep[];
  thinking: string;
  running: boolean;
  onOverride: (taskId: string, action: "retry" | "approve" | "override") => void;
  onResume: (missionId: string) => void;
  onSelectMission: (missionId: string) => void;
  onSaveAgent: (agentId: string, prompt: string) => Promise<void>;
  onOpenFile?: (path: string) => void;
  onRestore?: (path: string, backup?: string) => void;
  onClosePane: () => void;
}) {
  const [tab, setTab] = useState<BuilderTab>("board");
  const needsYou = board?.tasks.filter((t) => t.status === "needs_you" || t.status === "failed").length ?? 0;
  const agentLabel = (id: string | null | undefined) =>
    id ? agents.find((a) => a.id === id)?.label ?? id : undefined;

  const TABS: Array<{ id: BuilderTab; label: string; Icon: typeof KanbanSquare; badge?: number }> = [
    { id: "board", label: "Board", Icon: KanbanSquare, badge: needsYou || undefined },
    { id: "thinking", label: "Thinking & Actions", Icon: Brain },
    { id: "memory", label: "Memory", Icon: Database },
    { id: "teammates", label: "Teammates", Icon: Users },
    { id: "preview", label: "Preview", Icon: FileDiff, badge: previews.length || undefined },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex items-center gap-1 px-1">
        <p className="mr-1 flex items-center gap-1 text-xs font-semibold"><Zap size={12} className="text-indigo-500" /> Team Board</p>
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-medium transition-colors ${
              tab === t.id ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            }`}
          >
            <t.Icon size={11} />
            {t.label}
            {t.badge ? <span className="rounded-full bg-rose-500/15 px-1.5 text-[9px] text-rose-600 dark:text-rose-300">{t.badge}</span> : null}
          </button>
        ))}
        <button onClick={onClosePane} className="ml-auto rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800" title="Close board">
          <X size={14} />
        </button>
      </div>

      {tab === "board" && (
        <BoardTab
          board={board}
          missions={missions}
          agentLabel={agentLabel}
          liveOutput={liveOutput}
          running={running}
          onOverride={onOverride}
          onResume={onResume}
          onSelectMission={onSelectMission}
        />
      )}
      {tab === "thinking" && <ThinkingTab steps={steps} thinking={thinking} running={running} />}
      {tab === "memory" && <MemoryTab board={board} />}
      {tab === "teammates" && <TeammatesTab board={board} agents={agents} onSave={onSaveAgent} />}
      {tab === "preview" &&
        (previews.length > 0 ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1">
            {previews.map((p, i) => <PreviewCard key={i} preview={p} onOpenFile={onOpenFile} onRestore={onRestore} />)}
          </div>
        ) : (
          <EmptyHint text="Generated files, docx diffs and reports show up here." />
        ))}
      <p className="flex items-center gap-1 px-1 text-[9px] text-zinc-400">
        <ClipboardList size={9} /> Board persists in ~/.localcrew/board.db — survives restarts.
      </p>
    </div>
  );
}
