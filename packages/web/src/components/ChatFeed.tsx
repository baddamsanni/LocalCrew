import { Bot, FileCheck, Hammer, Info } from "lucide-react";
import { useEffect, useRef } from "react";
import { md } from "../markdown";
import type { ChatAgent, FeedItem } from "../types";

const AGENT_META: Record<ChatAgent, { label: string; Icon: typeof Bot; badge: string }> = {
  assistant: { label: "Assistant", Icon: Bot, badge: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" },
  builder: { label: "Builder", Icon: Hammer, badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300" },
  system: { label: "System", Icon: Info, badge: "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400" },
};

function AgentBubble({ item }: { item: Extract<FeedItem, { kind: "agent" }> }) {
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
        </div>
      </div>
    </div>
  );
}

export function ChatFeed({
  items,
  empty,
  runStatus,
}: {
  items: FeedItem[];
  empty: React.ReactNode;
  /** Live compact progress pill (builder mode). */
  runStatus?: string | null;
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
          const key = (item.kind === "agent" || item.kind === "user" ? item.id : undefined) ?? i;
          if (item.kind === "user") {
            return (
              <div key={key} className="flex justify-end">
                <div className="max-w-2xl whitespace-pre-wrap rounded-2xl rounded-br-md bg-zinc-100 px-4 py-2.5 text-sm dark:bg-zinc-800">
                  {item.text}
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
          return <AgentBubble key={key} item={item} />;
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
