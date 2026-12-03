import { Brain, Check, ChevronDown, Settings } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ProviderId, ProviderInfo } from "../types";

interface Props {
  providers: ProviderInfo[];
  onSelect: (id: ProviderId) => void;
  onOpenSettings: () => void;
}

/** Top-bar "brain" selector: local GGUF vs external API (OpenRouter). */
export function ProviderSwitcher({ providers, onSelect, onOpenSettings }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = providers.find((p) => p.active);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm shadow-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        title="Choose which brain the crew uses"
      >
        <Brain size={15} className="text-indigo-500" />
        <span className="max-w-52 truncate">
          {active ? active.modelName : "Select brain"}
        </span>
        <ChevronDown size={14} className="text-zinc-400" />
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-zinc-200 bg-white p-2 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
          <p className="px-3 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Crew brain
          </p>
          {providers.map((p) => (
            <button
              key={p.id}
              onClick={() => {
                setOpen(false);
                if (p.id === "openrouter" && !p.ready) onOpenSettings();
                else onSelect(p.id);
              }}
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60 ${
                p.active ? "bg-indigo-50 dark:bg-indigo-500/10" : ""
              }`}
            >
              <div>
                <div className="flex items-center gap-2">
                  <span className={`h-2 w-2 rounded-full ${p.ready ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"}`} />
                  <span className="font-medium">{p.label}</span>
                </div>
                <p className="mt-0.5 pl-4 text-xs text-zinc-500">
                  {p.modelName}
                  {p.readyHint ? ` — ${p.readyHint}` : ""}
                </p>
              </div>
              {p.active && <Check size={15} className="shrink-0 text-indigo-500" />}
            </button>
          ))}
          <button
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
            className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"
          >
            <Settings size={13} /> API key &amp; workspace settings…
          </button>
        </div>
      )}
    </div>
  );
}
