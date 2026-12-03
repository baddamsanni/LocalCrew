import { Check, ChevronDown, Cpu, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatGb, formatSpeed } from "../api";
import type { DownloadProgress, EngineStatus, ModelCard } from "../types";

interface Props {
  cards: ModelCard[];
  progress: Record<string, DownloadProgress>;
  engineStatus: EngineStatus;
  onSwitch: (modelId: string) => void;
  onDownload: (modelId: string) => void;
  onUnload: () => void;
}

/** Top-bar local-model switcher: downloaded GGUFs, downloads, hot-swap. */
export function ModelSwitcher({ cards, progress, engineStatus, onSwitch, onDownload, onUnload }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = cards.find((c) => c.active);
  const busy = engineStatus === "loading" || engineStatus === "preparing";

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
        title="Local GGUF models"
      >
        <Cpu size={15} className="text-emerald-500" />
        <span className="max-w-44 truncate">
          {busy ? "Loading model…" : active ? active.name : "No local model"}
        </span>
        <ChevronDown size={14} className="text-zinc-400" />
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-zinc-200 bg-white p-2 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
          <p className="px-3 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Local models
          </p>
          {cards.map((card) => {
            const dl = progress[card.id];
            return (
              <div
                key={card.id}
                className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium">{card.name}</span>
                    <span className="text-xs text-zinc-400">{card.quantization}</span>
                    {card.active && <Check size={13} className="text-emerald-500" />}
                  </div>
                  {dl ? (
                    <div className="mt-1">
                      <div className="h-1.5 w-40 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                        <div className="h-full bg-indigo-500" style={{ width: `${dl.percent}%` }} />
                      </div>
                      <span className="text-xs text-zinc-500">
                        {dl.percent.toFixed(0)}% · {formatSpeed(dl.bytesPerSecond)}
                      </span>
                    </div>
                  ) : (
                    <span className="text-xs text-zinc-500">
                      {card.downloaded ? "downloaded" : `${formatGb(card.sizeBytes)} download`}
                      {!card.allowed && " · not for this machine"}
                    </span>
                  )}
                </div>
                {card.downloaded ? (
                  !card.active && (
                    <button
                      onClick={() => onSwitch(card.id)}
                      disabled={busy}
                      className="shrink-0 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Load
                    </button>
                  )
                ) : (
                  card.allowed &&
                  !dl && (
                    <button
                      onClick={() => onDownload(card.id)}
                      className="flex shrink-0 items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                    >
                      <Download size={12} /> Get
                    </button>
                  )
                )}
              </div>
            );
          })}
          {active && (
            <button
              onClick={onUnload}
              className="mt-1 w-full rounded-lg px-3 py-2 text-left text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"
            >
              Unload model (free memory)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
