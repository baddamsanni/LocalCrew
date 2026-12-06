import { Bot, Check, Diff, Download, FileCheck, FileText, FolderOpen, Hammer, Info, Paperclip, ShieldQuestion, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "../api";
import { md } from "../markdown";
import type { ChatAgent, FeedItem, FileCard } from "../types";

const AGENT_META: Record<ChatAgent, { label: string; Icon: typeof Bot; badge: string }> = {
  assistant: { label: "Assistant", Icon: Bot, badge: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" },
  builder: { label: "Builder", Icon: Hammer, badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300" },
  system: { label: "System", Icon: Info, badge: "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400" },
};

function AgentBubble({
  item,
  onViewDiff,
  onBossRecover,
}: {
  item: Extract<FeedItem, { kind: "agent" }>;
  onViewDiff?: (file: FileCard) => void;
  onBossRecover?: (action: "continue" | "retry" | "compact_and_retry") => void;
}) {
  const meta = AGENT_META[item.agent] ?? AGENT_META.system;
  return (
    <div className="flex gap-3">
      <div className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-200 dark:border-transparent ${meta.badge}`}>
        <meta.Icon size={14} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-0.5 flex items-center gap-2">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{meta.label}</span>
          {item.status !== "done" && (
            <span className="flex items-center gap-1 text-xs text-zinc-400 dark:text-zinc-500">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              {item.activity ?? (item.status === "thinking" ? "thinking…" : "writing…")}
            </span>
          )}
        </div>
        <div className="text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
          <div
            className="prose prose-sm max-w-none dark:prose-invert prose-p:my-2 prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-headings:my-3 prose-pre:my-2 prose-pre:bg-zinc-100 prose-pre:text-zinc-800 dark:prose-pre:bg-zinc-800 dark:prose-pre:text-zinc-100 prose-code:before:content-none prose-code:after:content-none"
            dangerouslySetInnerHTML={{ __html: md(item.text) }}
          />
          {item.status === "writing" && (
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-zinc-400 align-middle" />
          )}
          {item.stopped && (
            <span className="mt-1 inline-block rounded-full bg-zinc-500/10 px-2 py-0.5 text-[10px] font-medium text-zinc-400 dark:text-zinc-500">
              ■ Stopped
            </span>
          )}
        </div>
        {item.files?.map((f) => <FileCardView key={f.fileId} file={f} onViewDiff={onViewDiff} />)}
        {item.bossAlert && <BossAlertCard alert={item.bossAlert} onAction={onBossRecover} />}
      </div>
    </div>
  );
}

/** High-visibility stop-reason card — the "never stop silently" contract. */
function BossAlertCard({
  alert,
  onAction,
}: {
  alert: import("../types").BossAlert;
  onAction?: (action: "continue" | "retry" | "compact_and_retry") => void;
}) {
  const err = alert.severity === "error";
  const labels: Record<string, string> = { continue: "Continue", retry: "Retry", compact_and_retry: "Compact & Retry" };
  return (
    <div
      className={`mt-3 max-w-lg rounded-xl border px-3.5 py-3 ${
        err
          ? "border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950/40"
          : "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40"
      }`}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white ${
            err ? "bg-red-500" : "bg-amber-500"
          }`}
        >
          !
        </span>
        <div className="min-w-0 flex-1">
          <p className={`text-[13px] font-semibold leading-snug ${err ? "text-red-800 dark:text-red-200" : "text-amber-800 dark:text-amber-200"}`}>
            {alert.headline}
          </p>
          <p className={`mt-1 text-[11.5px] leading-relaxed ${err ? "text-red-700/80 dark:text-red-300/80" : "text-amber-700/80 dark:text-amber-300/80"}`}>
            {alert.detail}
          </p>
          <p className="mt-1.5 font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
            {alert.modelId ?? "unknown model"} · {alert.stopReason}
            {alert.tokensUsed !== undefined ? ` · ${alert.tokensUsed.toLocaleString()} tokens` : ""}
          </p>
          {alert.suggestedActions.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {alert.suggestedActions.map((a) => (
                <button
                  key={a}
                  onClick={() => onAction?.(a)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium text-white shadow-sm transition-colors ${
                    err ? "bg-red-600 hover:bg-red-500" : "bg-amber-600 hover:bg-amber-500"
                  }`}
                >
                  {labels[a] ?? a}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const fmtSize = (n: number) => (n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Downloadable output file card (edited .docx/.pdf) under the assistant reply. */
function FileCardView({ file, onViewDiff }: { file: FileCard; onViewDiff?: (file: FileCard) => void }) {
  return (
    <div className="mt-3 max-w-md rounded-xl border border-zinc-200 bg-white px-3.5 py-3 dark:border-zinc-700 dark:bg-zinc-900">
      <div className="flex items-center gap-2.5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">
          <FileText size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold text-zinc-800 dark:text-zinc-200">{file.filename}</p>
          <p className="text-[11px] text-zinc-400">{fmtSize(file.sizeBytes)}</p>
        </div>
      </div>
      {file.diffSummary && (
        <p className="mt-2 line-clamp-2 text-[11px] text-zinc-500 dark:text-zinc-400">{file.diffSummary}</p>
      )}
      <div className="mt-2.5 flex items-center gap-2">
        <a
          href={file.downloadUrl}
          download={file.filename}
          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-500"
        >
          <Download size={12} /> {file.revealPath ? "Download Copy" : "Download"}
        </a>
        {file.revealPath && (
          <button
            onClick={() => void api.revealFile(file.revealPath!).catch(() => undefined)}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-300 px-3 py-1.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            title={file.revealPath}
          >
            <FolderOpen size={12} /> Reveal in Finder
          </button>
        )}
        {file.beforeText !== undefined && file.afterText !== undefined && (
          <button
            onClick={() => onViewDiff?.(file)}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-300 px-3 py-1.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Diff size={12} /> View Diff
          </button>
        )}
      </div>
    </div>
  );
}

/** Human-in-the-loop card for approval-gated tools (edit_word_doc, send_file_to_telegram). */
function ApprovalCard({
  item,
  onRespond,
}: {
  item: Extract<FeedItem, { kind: "approval" }>;
  onRespond?: (id: string, approved: boolean) => void;
}) {
  const path = typeof item.detail.path === "string" ? item.detail.path : undefined;
  const caption = typeof item.detail.caption === "string" ? item.detail.caption : undefined;
  const reps = Array.isArray(item.detail.replacements)
    ? (item.detail.replacements as Array<{ find?: string; replace?: string }>)
    : [];
  const appends = Array.isArray(item.detail.appendParagraphs) ? item.detail.appendParagraphs.length : 0;
  return (
    <div className="flex justify-center">
      <div
        className={`w-full max-w-lg rounded-xl border px-4 py-3 ${
          item.resolved
            ? item.resolved === "approved"
              ? "border-emerald-300/60 bg-emerald-50/60 dark:border-emerald-500/30 dark:bg-emerald-500/5"
              : "border-rose-300/60 bg-rose-50/60 dark:border-rose-500/30 dark:bg-rose-500/5"
            : "border-amber-300/70 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-500/5"
        }`}
      >
        <div className="flex items-center gap-2">
          <ShieldQuestion size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
          <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">Approval needed — {item.tool}</p>
        </div>
        <p className="mt-1.5 text-xs text-zinc-600 dark:text-zinc-300">{item.summary}</p>
        {path && <p className="mt-1 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{path}</p>}
        {caption && <p className="mt-0.5 text-[11px] italic text-zinc-500">“{caption}”</p>}
        {reps.length > 0 && (
          <div className="mt-1.5 space-y-1">
            {reps.slice(0, 4).map((r, i) => (
              <div key={i} className="rounded-md bg-white/70 px-2 py-1 font-mono text-[10.5px] dark:bg-zinc-900/60">
                <span className="text-rose-500 line-through">{(r.find ?? "").slice(0, 80)}</span>
                <span className="mx-1 text-zinc-400">→</span>
                <span className="text-emerald-600 dark:text-emerald-400">{(r.replace ?? "").slice(0, 80)}</span>
              </div>
            ))}
            {reps.length > 4 && <p className="text-[10px] text-zinc-400">+{reps.length - 4} more</p>}
          </div>
        )}
        {appends > 0 && <p className="mt-1 text-[10.5px] text-zinc-500">+ {appends} appended paragraph{appends === 1 ? "" : "s"}</p>}
        <div className="mt-2.5 flex items-center gap-2">
          {item.resolved ? (
            <span
              className={`text-[11px] font-medium ${
                item.resolved === "approved" ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500"
              }`}
            >
              {item.resolved === "approved" ? "✓ Approved" : "✗ Denied"}
            </span>
          ) : (
            <>
              <button
                onClick={() => onRespond?.(item.id, true)}
                className="flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500"
              >
                <Check size={12} /> Approve
              </button>
              <button
                onClick={() => onRespond?.(item.id, false)}
                className="flex items-center gap-1 rounded-lg border border-zinc-300 px-3 py-1.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <X size={12} /> Deny
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function ChatFeed({
  items,
  empty,
  runStatus,
  onRespondApproval,
  onViewDiff,
  onBossRecover,
}: {
  items: FeedItem[];
  empty: React.ReactNode;
  /** Live compact progress pill (builder mode). */
  runStatus?: string | null;
  onRespondApproval?: (id: string, approved: boolean) => void;
  onViewDiff?: (file: FileCard) => void;
  onBossRecover?: (action: "continue" | "retry" | "compact_and_retry") => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Stick to the bottom only while the user hasn't scrolled up to read history.
  const pinnedRef = useRef(true);
  const lastUserSeqRef = useRef(-1);
  useEffect(() => {
    // A new user message re-pins — the user just engaged, so snap to bottom.
    const lastUser = items.findLast((it) => it.kind === "user");
    if (lastUser && lastUser.seq !== lastUserSeqRef.current) {
      lastUserSeqRef.current = lastUser.seq;
      pinnedRef.current = true;
    }
    if (pinnedRef.current) ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [items, runStatus]);

  // Order strictly by the monotonic sequence index — never by clocks.
  const ordered = [...items].sort((a, b) => a.seq - b.seq);

  if (ordered.length === 0 && !runStatus) {
    return <div className="flex h-full items-center justify-center px-6">{empty}</div>;
  }

  return (
    <div
      ref={ref}
      className="flex-1 overflow-y-auto"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {ordered.map((item, i) => {
          // Stable key: unique message id when present (index fallback for
          // legacy loaded messages) — prunes/edits can never shift bubbles.
          const key = (item.kind === "agent" || item.kind === "user" || item.kind === "approval" ? item.id : undefined) ?? i;
          if (item.kind === "approval") {
            return <ApprovalCard key={key} item={item} onRespond={onRespondApproval} />;
          }
          if (item.kind === "user") {
            return (
              <div key={key} className="flex justify-end">
                <div className="max-w-2xl">
                  {item.attachments && item.attachments.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
                      {item.attachments.map((a) => (
                        <span
                          key={a.id}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                        >
                          <Paperclip size={11} className="text-indigo-500" />
                          {a.filename}
                          {a.sizeBytes ? <span className="text-zinc-400">· {fmtSize(a.sizeBytes)}</span> : null}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap rounded-2xl rounded-br-md bg-zinc-100 px-4 py-2.5 text-sm dark:bg-zinc-800">
                    {item.text}
                  </div>
                </div>
              </div>
            );
          }
          if (item.kind === "note") {
            return (
              <div key={key} className="flex justify-center">
                <div className="flex items-center gap-2 rounded-full border border-emerald-300/60 bg-emerald-50 px-3.5 py-1.5 text-xs text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                  <FileCheck size={13} />
                  Note saved to workspace: <span className="font-medium">{item.title}</span>
                  <span className="text-emerald-600/60 dark:text-emerald-400/50">{item.file}</span>
                </div>
              </div>
            );
          }
          return <AgentBubble key={key} item={item} onViewDiff={onViewDiff} onBossRecover={onBossRecover} />;
        })}
        {runStatus && (
          <div className="flex justify-center">
            <span className="flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-3.5 py-1.5 text-xs text-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-500" />
              {runStatus}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
