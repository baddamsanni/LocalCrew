import {
  CheckCircle2,
  CircleDashed,
  ExternalLink,
  FileDiff,
  Hammer,
  ListChecks,
  Loader2,
  RotateCcw,
  SearchCheck,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { md } from "../markdown";
import type { PreviewPayload, SubagentState } from "../types";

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

/** Sub-Agents tab: Builder's 3 workers, live. */
function SubagentList({ subagents }: { subagents: SubagentState[] }) {
  const hasAny = subagents.length > 0;
  const done = subagents.filter((s) => s.status === "done").length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <p className="px-1 text-[10px] text-zinc-500">
        {hasAny
          ? `Builder → assigning ${subagents.length} sub-tasks${done === subagents.length ? " — all done" : ` — ${done}/${subagents.length} done`}`
          : "Builder dispatches Architect, Executor & Reviewer here"}
      </p>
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

/** LCS line diff for .docx paragraph text. */
type DiffRow = { type: "same" | "add" | "del"; text: string };
function diffLines(before: string, after: string): DiffRow[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const m = a.length;
  const n = b.length;
  if (m * n > 400_000) {
    // Pathological size — render a plain two-column view instead.
    return [...a.map((t) => ({ type: "del" as const, text: t })), ...b.map((t) => ({ type: "add" as const, text: t }))];
  }
  const dp: number[] = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    let prev = 0;
    for (let j = 1; j <= n; j++) {
      const t = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = t;
    }
  }
  const rows: DiffRow[] = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      rows.unshift({ type: "same", text: a[i - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[j - 1] >= dp[j])) {
      rows.unshift({ type: "add", text: b[j - 1] });
      j--;
    } else {
      rows.unshift({ type: "del", text: a[i - 1] });
      i--;
    }
  }
  while (j-- > 0) rows.unshift({ type: "add", text: b[j] });
  while (i-- > 0) rows.unshift({ type: "del", text: a[i] });
  return rows;
}

/** One preview card: docx diff or rendered markdown/code. */
export function PreviewCard({
  preview,
  onOpenFile,
  onRestore,
}: {
  preview: PreviewPayload;
  onOpenFile?: (path: string) => void;
  onRestore?: (path: string, backup?: string) => void;
}) {
  const [showBefore, setShowBefore] = useState(false);

  return (
    <div className="flex min-h-0 flex-col rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-100 px-3 py-2 dark:border-zinc-800/70">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-300">
            <FileDiff size={13} />
          </span>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold">
              {preview.title ?? (preview.path ? preview.path.split("/").pop() : "Preview")}
            </p>
            {preview.path && <p className="truncate text-[10px] text-zinc-400">{preview.path}</p>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {preview.kind === "docx-diff" && (
            <button
              onClick={() => setShowBefore((s) => !s)}
              className="rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              {showBefore ? "Hide before" : "Show before"}
            </button>
          )}
          {preview.path && onOpenFile && (
            <button
              onClick={() => onOpenFile(preview.path!)}
              title="Open file"
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <ExternalLink size={11} /> Open File
            </button>
          )}
          {preview.backupPath && onRestore && preview.path && (
            <button
              onClick={() => onRestore(preview.path!, preview.backupPath)}
              title={`Restore ${preview.backupPath}`}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-500/10"
            >
              <RotateCcw size={11} /> Restore Backup
            </button>
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2">
        {preview.kind === "pdf-diff" && preview.beforeUrl && preview.afterUrl ? (
          <div className="flex h-full min-h-[420px] flex-col gap-2">
            {preview.mode && (
              <p className="shrink-0 text-[10px] uppercase tracking-wide text-zinc-400">
                {preview.mode === "reflow"
                  ? "Reflow rewrite — layout rebuilt as print-ready HTML"
                  : "Structural edit — original vector layout preserved"}
              </p>
            )}
            <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
              <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-700">
                <p className="shrink-0 border-b border-zinc-200 bg-zinc-50 px-2 py-1 text-[10px] font-semibold text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-400">
                  Before
                </p>
                <iframe title="PDF before" src={preview.beforeUrl} className="min-h-0 flex-1 bg-white" />
              </div>
              <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-emerald-300 dark:border-emerald-700">
                <p className="shrink-0 border-b border-emerald-200 bg-emerald-50 px-2 py-1 text-[10px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                  After
                </p>
                <iframe title="PDF after" src={preview.afterUrl} className="min-h-0 flex-1 bg-white" />
              </div>
            </div>
          </div>
        ) : (preview.kind === "docx-diff" || preview.kind === "pdf-diff") &&
          preview.beforeText !== undefined &&
          preview.afterText !== undefined ? (
          <div className="font-mono text-[11px] leading-relaxed">
            {diffLines(preview.beforeText, preview.afterText).map((r, i) => (
              <div
                key={i}
                className={
                  r.type === "add"
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : r.type === "del"
                      ? showBefore
                        ? "bg-rose-500/10 text-rose-600 line-through dark:text-rose-400"
                        : "hidden"
                      : "text-zinc-600 dark:text-zinc-300"
                }
              >
                <span className="mr-2 inline-block w-3 select-none text-zinc-400">
                  {r.type === "add" ? "+" : r.type === "del" ? "−" : " "}
                </span>
                {r.text || " "}
              </div>
            ))}
          </div>
        ) : (
          <div
            className="prose prose-xs max-w-none dark:prose-invert prose-p:my-1.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-headings:my-2 prose-pre:my-1.5 prose-pre:bg-zinc-100 prose-pre:text-zinc-800 dark:prose-pre:bg-zinc-800 dark:prose-pre:text-zinc-100 prose-code:before:content-none prose-code:after:content-none"
            dangerouslySetInnerHTML={{ __html: md(preview.content ?? preview.afterText ?? "") }}
          />
        )}
      </div>
    </div>
  );
}

/** VS Code-style right workbench drawer: Sub-Agents | Preview & Diff. */
export function SubagentPanel({
  subagents,
  previews = [],
  tab = "agents",
  onTab,
  onOpenFile,
  onRestore,
}: {
  subagents: SubagentState[];
  previews?: PreviewPayload[];
  tab?: "agents" | "preview";
  onTab?: (tab: "agents" | "preview") => void;
  onOpenFile?: (path: string) => void;
  onRestore?: (path: string, backup?: string) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex items-center gap-1 px-1">
        <p className="mr-2 text-xs font-semibold">Workbench</p>
        {(
          [
            { id: "agents" as const, label: "Sub-Agents", badge: subagents.filter((s) => s.status === "working").length },
            { id: "preview" as const, label: "Preview & Diff", badge: previews.length },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            onClick={() => onTab?.(t.id)}
            className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-medium transition-colors ${
              tab === t.id
                ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300"
                : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            }`}
          >
            {t.label}
            {t.badge > 0 && (
              <span className="rounded-full bg-indigo-500/15 px-1.5 text-[9px] text-indigo-600 dark:text-indigo-300">
                {t.badge}
              </span>
            )}
          </button>
        ))}
      </div>
      {tab === "agents" ? (
        <SubagentList subagents={subagents} />
      ) : previews.length > 0 ? (
        previews.map((p, i) => <PreviewCard key={i} preview={p} onOpenFile={onOpenFile} onRestore={onRestore} />)
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700">
          <p className="px-6 text-center text-xs text-zinc-400 dark:text-zinc-600">
            Generated code, reports and <strong>.docx</strong> edits show up here with before/after diffs.
          </p>
        </div>
      )}
    </div>
  );
}
