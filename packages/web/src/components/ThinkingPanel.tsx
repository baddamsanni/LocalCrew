import { Brain, CheckCircle2, Loader2, X, XCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ActionStep } from "../types";

export interface ThinkingPanelProps {
  /** Live action timeline for the current/latest turn. */
  steps: ActionStep[];
  /** Streamed reasoning text for the current/latest turn. */
  thinking: string;
  /** A turn is still producing steps/thoughts. */
  running: boolean;
  onClose: () => void;
}

const fmtMs = (ms?: number) => (ms === undefined ? "" : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(1, Math.round(ms))}ms`);

function StepIcon({ state }: { state: ActionStep["state"] }) {
  if (state === "running") return <Loader2 size={13} className="animate-spin text-indigo-500" />;
  if (state === "error") return <XCircle size={13} className="text-rose-500" />;
  return <CheckCircle2 size={13} className="text-emerald-500" />;
}

/** Collapsible right-side "Thinking & Live Actions" drawer. */
export function ThinkingPanel({ steps, thinking, running, onClose }: ThinkingPanelProps) {
  const thinkBox = useRef<HTMLDivElement>(null);

  // Auto-scroll the reasoning stream to the newest delta.
  useEffect(() => {
    const el = thinkBox.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thinking]);

  return (
    <aside className="flex w-72 shrink-0 flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950 xl:w-80">
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-200 px-3 dark:border-zinc-800">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          <Brain size={13} className={running ? "animate-pulse text-indigo-500" : ""} />
          Thinking &amp; Actions
          {running && <span className="text-[10px] font-normal normal-case text-indigo-500">live</span>}
        </span>
        <button
          onClick={onClose}
          className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
          title="Close panel"
        >
          <X size={14} />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {/* Live action timeline */}
        <div className="max-h-[45%] shrink-0 overflow-y-auto px-3 py-2">
          {steps.length === 0 ? (
            <p className="py-3 text-center text-[11px] text-zinc-400 dark:text-zinc-600">
              {running ? "Waiting for the first action…" : "No actions this turn"}
            </p>
          ) : (
            <ol className="space-y-1.5">
              {steps.map((s) => (
                <li key={s.stepId} className="flex items-start gap-2 text-xs">
                  <span className="mt-0.5 shrink-0">
                    <StepIcon state={s.state} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate ${s.state === "running" ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-600 dark:text-zinc-400"}`} title={s.title}>
                      {s.title}
                    </span>
                    {s.detail && (
                      <span className="block truncate text-[10px] text-zinc-400 dark:text-zinc-600" title={s.detail}>
                        {s.detail}
                      </span>
                    )}
                  </span>
                  {(s.durationMs !== undefined || s.toolName) && (
                    <span className="shrink-0 pt-0.5 text-[10px] tabular-nums text-zinc-400 dark:text-zinc-600">
                      {s.toolName && <span className="mr-1 rounded bg-zinc-100 px-1 dark:bg-zinc-800">{s.toolName}</span>}
                      {fmtMs(s.durationMs)}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>

        {/* Live thinking stream */}
        <div className="flex min-h-0 flex-1 flex-col border-t border-zinc-200 dark:border-zinc-800">
          <span className="shrink-0 px-3 pt-2 text-[10px] font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-600">
            Reasoning
          </span>
          <div
            ref={thinkBox}
            className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap px-3 py-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400"
          >
            {thinking || (
              <span className="text-zinc-400 dark:text-zinc-600">
                {running ? "No reasoning emitted yet…" : "No reasoning captured for this turn."}
              </span>
            )}
            {running && thinking && <span className="animate-pulse text-indigo-500">▍</span>}
          </div>
        </div>
      </div>
    </aside>
  );
}
