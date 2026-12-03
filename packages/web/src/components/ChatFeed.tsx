import { ArrowRight, Crown, Hammer, Lightbulb } from "lucide-react";
import { useEffect, useRef } from "react";
import type { AgentKind, CrewAgent, FeedItem } from "../types";

export const AGENT_META: Record<
  CrewAgent,
  { label: string; role: string; Icon: typeof Crown; badge: string; dot: string }
> = {
  coordinator: {
    label: "Coordinator",
    role: "Understands requests, delegates, synthesizes",
    Icon: Crown,
    dot: "bg-indigo-500",
    badge: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border border-indigo-500/30",
  },
  strategist: {
    label: "Strategist",
    role: "Plans and researches the approach",
    Icon: Lightbulb,
    dot: "bg-amber-500",
    badge: "bg-amber-500/10 text-amber-600 dark:text-amber-300 border border-amber-500/30",
  },
  builder: {
    label: "Builder",
    role: "Executes and produces deliverables",
    Icon: Hammer,
    dot: "bg-emerald-500",
    badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30",
  },
};

export function agentMeta(agent: AgentKind) {
  return agent === "system" ? null : AGENT_META[agent];
}

function AgentBubble({ item }: { item: Extract<FeedItem, { kind: "agent" }> }) {
  const meta = agentMeta(item.agent);
  const Icon = meta?.Icon;
  return (
    <div className="flex gap-3">
      <div
        className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
          meta?.badge ?? "bg-zinc-200 dark:bg-zinc-800"
        }`}
      >
        {Icon ? <Icon size={14} /> : <span className="text-xs">!</span>}
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-0.5 flex items-center gap-2">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            {meta?.label ?? "system"}
          </span>
          {item.status !== "done" && (
            <span className="flex items-center gap-1 text-xs text-zinc-400 dark:text-zinc-500">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              {item.status === "thinking" ? "thinking…" : "writing…"}
            </span>
          )}
        </div>
        <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
          {item.text}
          {item.status === "writing" && (
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-zinc-400 align-middle" />
          )}
        </div>
      </div>
    </div>
  );
}

function HandoffCard({ item }: { item: Extract<FeedItem, { kind: "handoff" }> }) {
  const from = AGENT_META[item.from];
  const to = AGENT_META[item.to];
  return (
    <div className="flex justify-center">
      <div className="flex max-w-md flex-col items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-2 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <span className={`flex items-center gap-1 rounded-full px-2 py-0.5 ${from.badge}`}>
            <from.Icon size={11} /> {from.label}
          </span>
          <ArrowRight size={12} className="text-zinc-400" />
          <span className={`flex items-center gap-1 rounded-full px-2 py-0.5 ${to.badge}`}>
            <to.Icon size={11} /> {to.label}
          </span>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{item.summary}</p>
        {item.items && item.items.length > 0 && (
          <div className="flex flex-wrap justify-center gap-1">
            {item.items.map((s, j) => (
              <span
                key={j}
                className="rounded-full bg-zinc-200/70 px-2 py-0.5 text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
              >
                {s}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function ChatFeed({ items, empty }: { items: FeedItem[]; empty: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [items]);

  if (items.length === 0) {
    return <div className="flex h-full items-center justify-center px-6">{empty}</div>;
  }

  return (
    <div ref={ref} className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {items.map((item, i) => {
          if (item.kind === "user") {
            return (
              <div key={i} className="flex justify-end">
                <div className="max-w-2xl whitespace-pre-wrap rounded-2xl rounded-br-md bg-zinc-100 px-4 py-2.5 text-sm dark:bg-zinc-800">
                  {item.text}
                </div>
              </div>
            );
          }
          if (item.kind === "handoff") return <HandoffCard key={i} item={item} />;
          return <AgentBubble key={i} item={item} />;
        })}
      </div>
    </div>
  );
}
