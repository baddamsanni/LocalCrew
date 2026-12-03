import type { Mode } from "../types";

const MODES: Array<{ id: Mode; label: string; hint: string }> = [
  { id: "qa", label: "Q&A", hint: "Fast conversational answers" },
  { id: "agent", label: "Agent", hint: "One autonomous agent, end to end" },
  { id: "builder", label: "Builder", hint: "3 sub-agents build in a side pane" },
];

/** VS Code-style segmented lifecycle toggle (sits inside the composer). */
export function ModeToggle({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  return (
    <div
      role="tablist"
      aria-label="Chat mode"
      className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5 dark:border-zinc-700 dark:bg-zinc-800/80"
    >
      {MODES.map((m) => (
        <button
          key={m.id}
          role="tab"
          aria-selected={mode === m.id}
          title={m.hint}
          onClick={() => onChange(m.id)}
          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
            mode === m.id
              ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-950 dark:text-zinc-100"
              : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
          }`}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}
