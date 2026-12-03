import { useEffect, useRef, useState } from "react";
import type {
  AgentKind,
  AgentMessage,
  DownloadProgress,
  EngineStatus,
  HardwareResponse,
  Task,
} from "../types";
import { ModelSwitcher } from "./ModelSwitcher";

interface Props {
  hw: HardwareResponse;
  tasks: Task[];
  messages: AgentMessage[];
  progress: Record<string, DownloadProgress>;
  engineStatus: EngineStatus;
  onSend: (prompt: string) => void;
  onDownload: (modelId: string) => void;
  onSwitch: (modelId: string) => void;
  onUnload: () => void;
  onBackToOnboarding: () => void;
}

const AGENT_META: Record<Exclude<AgentKind, "system">, { label: string; role: string; dot: string; chip: string }> = {
  coordinator: {
    label: "Coordinator",
    role: "Understands requests, delegates, synthesizes",
    dot: "bg-indigo-400",
    chip: "bg-indigo-500/15 text-indigo-300",
  },
  strategist: {
    label: "Strategist",
    role: "Plans and researches the approach",
    dot: "bg-amber-400",
    chip: "bg-amber-500/15 text-amber-300",
  },
  builder: {
    label: "Builder",
    role: "Executes and produces deliverables",
    dot: "bg-emerald-400",
    chip: "bg-emerald-500/15 text-emerald-300",
  },
};

const STATUS_STYLE: Record<Task["status"], string> = {
  queued: "bg-zinc-700/50 text-zinc-300",
  running: "bg-amber-500/15 text-amber-300",
  done: "bg-emerald-500/15 text-emerald-300",
  failed: "bg-red-500/15 text-red-300",
};

export function Workspace(props: Props) {
  const { hw, tasks, messages, progress, engineStatus } = props;
  const [draft, setDraft] = useState("");
  const feedRef = useRef<HTMLDivElement>(null);
  const anyTaskRunning = tasks.some((t) => t.status === "running");

  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight });
  }, [messages]);

  const send = () => {
    const prompt = draft.trim();
    if (!prompt) return;
    setDraft("");
    props.onSend(prompt);
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
        <div className="flex items-center gap-3">
          <button onClick={props.onBackToOnboarding} className="text-sm font-semibold tracking-tight">
            localcrew
          </button>
          <span className="hidden text-xs text-zinc-500 sm:inline">
            {hw.cpuModel} · {hw.totalRamGb} GB · {hw.gpuBackend}
          </span>
        </div>
        <ModelSwitcher
          cards={hw.cards}
          progress={progress}
          engineStatus={engineStatus}
          onSwitch={props.onSwitch}
          onDownload={props.onDownload}
          onUnload={props.onUnload}
        />
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-72 shrink-0 flex-col gap-4 overflow-y-auto border-r border-zinc-800 p-4">
          <section>
            <h2 className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">Crew</h2>
            <div className="space-y-2">
              {(Object.keys(AGENT_META) as Array<keyof typeof AGENT_META>).map((key) => {
                const meta = AGENT_META[key];
                const working = anyTaskRunning && messages.at(-1)?.agent === key;
                return (
                  <div key={key} className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${meta.dot} ${working ? "animate-pulse" : ""}`} />
                      <span className="text-sm font-medium">{meta.label}</span>
                      <span className="ml-auto text-xs text-zinc-500">{working ? "working" : "idle"}</span>
                    </div>
                    <p className="mt-1 text-xs text-zinc-500">{meta.role}</p>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="min-h-0 flex-1">
            <h2 className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">Tasks</h2>
            {tasks.length === 0 ? (
              <p className="text-xs text-zinc-600">No tasks yet — send a prompt to create one.</p>
            ) : (
              <ul className="space-y-1.5">
                {tasks.map((t) => (
                  <li key={t.id} className="rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-3 py-2">
                    <p className="truncate text-sm">{t.title}</p>
                    <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_STYLE[t.status]}`}>
                      {t.status}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col">
          <div ref={feedRef} className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {messages.length === 0 ? (
              <div className="flex h-full items-center justify-center">
                <p className="max-w-sm text-center text-sm text-zinc-600">
                  Describe a goal — the Coordinator will break it down and hand off to the
                  Strategist and Builder. Full orchestration lands in Step 2.
                </p>
              </div>
            ) : (
              messages.map((m) => {
                const meta = m.agent === "system" ? null : AGENT_META[m.agent];
                return (
                  <div key={m.id} className="max-w-3xl">
                    <span
                      className={`mb-1 inline-block rounded-full px-2 py-0.5 text-xs ${
                        meta ? meta.chip : "bg-zinc-700/40 text-zinc-400"
                      }`}
                    >
                      {meta ? meta.label : "system"}
                    </span>
                    <div className="whitespace-pre-wrap rounded-xl border border-zinc-800/70 bg-zinc-900/50 px-4 py-3 text-sm leading-relaxed">
                      {m.content}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="border-t border-zinc-800 p-4">
            <div className="mx-auto flex max-w-3xl items-end gap-2">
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
                placeholder="Give the crew a task… (Enter to send)"
                className="flex-1 resize-none rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm outline-none placeholder:text-zinc-600 focus:border-indigo-500"
              />
              <button
                onClick={send}
                disabled={!draft.trim()}
                className="rounded-xl bg-indigo-600 px-4 py-3 text-sm font-medium hover:bg-indigo-500 disabled:opacity-40"
              >
                Send
              </button>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
