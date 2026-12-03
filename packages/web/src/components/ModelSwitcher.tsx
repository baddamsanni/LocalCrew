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
        className="flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-sm hover:bg-zinc-800"
      >
        <span
          className={`h-2 w-2 rounded-full ${
            engineStatus === "ready" ? "bg-emerald-400" : busy ? "animate-pulse bg-amber-400" : "bg-zinc-600"
          }`}
        />
        {busy ? "Loading model…" : active ? active.name : "No model loaded"}
        <span className="text-zinc-500">▾</span>
      </button>

      {open && (
        <div className="absolute right-0 z-20 mt-2 w-80 rounded-xl border border-zinc-800 bg-zinc-900 p-2 shadow-2xl">
          {cards.map((card) => {
            const dl = progress[card.id];
            return (
              <div
                key={card.id}
                className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm hover:bg-zinc-800/60"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium">{card.name}</span>
                    <span className="text-xs text-zinc-500">{card.quantization}</span>
                    {card.active && <span className="text-xs text-emerald-400">● active</span>}
                  </div>
                  {dl ? (
                    <div className="mt-1">
                      <div className="h-1.5 w-40 overflow-hidden rounded-full bg-zinc-800">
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
                      className="shrink-0 rounded-md bg-emerald-600/90 px-2.5 py-1 text-xs font-medium hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Switch
                    </button>
                  )
                ) : (
                  card.allowed &&
                  !dl && (
                    <button
                      onClick={() => onDownload(card.id)}
                      className="shrink-0 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium hover:bg-indigo-500"
                    >
                      Download
                    </button>
                  )
                )}
              </div>
            );
          })}
          {active && (
            <button
              onClick={onUnload}
              className="mt-1 w-full rounded-lg px-3 py-2 text-left text-xs text-zinc-400 hover:bg-zinc-800/60"
            >
              Unload model (free memory)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
