import { CheckCircle2, CircleDashed, Hammer, ListChecks, Loader2, SearchCheck } from "lucide-react";
import { useEffect, useRef } from "react";
import { md } from "../markdown";
import type { SubagentState } from "../types";

const META: Record<SubagentState["name"], { label: string; sub: string; Icon: typeof Hammer; badge: string }> = {
  architect: {
    label: "Architect",
    sub: "Planner — structure & edge cases",
    Icon: ListChecks,
    badge: "bg-amber-500/10 text-amber-600 dark:text-amber-300",
  },
  executor: {
    label: "Executor",
    sub: "Maker — drafts the deliverable",
    Icon: Hammer,
    badge: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300",
  },
  reviewer: {
    label: "Reviewer",
    sub: "Polish — verifies & finalizes",
    Icon: SearchCheck,
    badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
  },
};

function StatusPill({ status }: { status: SubagentState["status"] }) {
  if (status === "done")
    return (
      <span className="flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-300">
        <CheckCircle2 size={11} /> Done
      </span>
    );
  if (status === "working")
    return (
      <span className="flex items-center gap-1 rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
        <Loader2 size={11} className="animate-spin" /> Working…
      </span>
    );
  return (
    <span className="flex items-center gap-1 rounded-full bg-zinc-500/10 px-2 py-0.5 text-[10px] font-medium text-zinc-500">
      <CircleDashed size={11} /> Queued
    </span>
  );
}

function SubagentCard({ agent }: { agent: SubagentState }) {
  const meta = META[agent.name];
  const outRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    outRef.current?.scrollTo({ top: outRef.current.scrollHeight });
  }, [agent.output]);

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-100 px-3 py-2 dark:border-zinc-800/70">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${meta.badge}`}>
            <meta.Icon size={13} />
          </span>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold">{meta.label}</p>
            <p className="truncate text-[10px] text-zinc-400">{agent.title || meta.sub}</p>
          </div>
        </div>
        <StatusPill status={agent.status} />
      </div>
      <div ref={outRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {agent.output ? (
          <div className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
            <div
              className="prose prose-xs max-w-none dark:prose-invert prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-headings:my-2 prose-pre:my-1.5 prose-pre:bg-zinc-100 prose-pre:text-zinc-800 dark:prose-pre:bg-zinc-800 dark:prose-pre:text-zinc-100 prose-code:before:content-none prose-code:after:content-none"
              dangerouslySetInnerHTML={{ __html: md(agent.output) }}
            />
            {agent.status === "working" && (
              <span className="ml-0.5 inline-block h-3 w-1 animate-pulse rounded-sm bg-zinc-400 align-middle" />
            )}
          </div>
        ) : (
          <p className="text-[11px] italic text-zinc-400 dark:text-zinc-600">
            {agent.status === "queued" ? "Waiting for upstream sub-agents…" : "Starting…"}
          </p>
        )}
      </div>
    </div>
  );
}

/** VS Code-style right workbench drawer: Builder's 3 sub-agents, live. */
export function SubagentPanel({ subagents }: { subagents: SubagentState[] }) {
  const hasAny = subagents.length > 0;
  const done = subagents.filter((s) => s.status === "done").length;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex items-center justify-between px-1">
        <div>
          <p className="text-xs font-semibold">Sub-Agent Workspace</p>
          <p className="text-[10px] text-zinc-500">
            {hasAny
              ? `Builder → assigning ${subagents.length} sub-tasks${done === subagents.length ? " — all done" : ` — ${done}/${subagents.length} done`}`
              : "Builder dispatches Architect, Executor & Reviewer here"}
          </p>
        </div>
      </div>
      {hasAny ? (
        subagents.map((a) => <SubagentCard key={a.name} agent={a} />)
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700">
          <p className="px-6 text-center text-xs text-zinc-400 dark:text-zinc-600">
            In <strong>Builder</strong> mode the lead agent dispatches work to 3 sub-agents here — live.
          </p>
        </div>
      )}
    </div>
  );
}
