import { Cpu, Download, KeyRound, MemoryStick, MonitorSmartphone } from "lucide-react";
import { formatGb, formatSpeed } from "../api";
import type { DownloadProgress, HardwareResponse } from "../types";

interface Props {
  hw: HardwareResponse;
  progress: Record<string, DownloadProgress>;
  activating: boolean;
  onDownload: (modelId: string) => void;
  onActivate: (modelId: string) => void;
  onEnter: () => void;
  onUseApiKey: () => void;
}

const GPU_LABEL: Record<string, string> = {
  metal: "Metal",
  cuda: "CUDA",
  vulkan: "Vulkan",
  cpu: "CPU only",
};

export function Onboarding({ hw, progress, activating, onDownload, onActivate, onEnter, onUseApiKey }: Props) {
  const anyDownloaded = hw.cards.some((c) => c.downloaded);

  return (
    <div className="flex min-h-full items-center justify-center px-6 py-10">
      <div className="w-full max-w-3xl rounded-2xl border border-zinc-200 bg-white p-8 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
        <header className="mb-6">
          <h1 className="text-2xl font-semibold tracking-tight">Welcome to localcrew</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            A private 3-agent crew that runs entirely on this machine. Choose its brain to get started.
          </p>
        </header>

        <div className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950/50 dark:text-zinc-300">
          <span className="flex items-center gap-1.5">
            <Cpu size={14} className="text-zinc-400" /> {hw.cpuModel}
          </span>
          <span className="flex items-center gap-1.5">
            <MemoryStick size={14} className="text-zinc-400" /> {hw.totalRamGb} GB{" "}
            {hw.isAppleSilicon ? "unified memory" : "RAM"}
          </span>
          <span className="flex items-center gap-1.5">
            <MonitorSmartphone size={14} className="text-zinc-400" /> {GPU_LABEL[hw.gpuBackend]} · {hw.osLabel}
          </span>
        </div>
        <p className="-mt-4 mb-5 text-sm text-indigo-600 dark:text-indigo-300">{hw.selection.reason}</p>

        <div className="grid gap-3 sm:grid-cols-2">
          {hw.cards.map((card) => {
            const dl = progress[card.id];
            return (
              <div
                key={card.id}
                className={`rounded-xl border p-4 transition-colors ${
                  card.recommended
                    ? "border-indigo-400/60 bg-indigo-50/50 dark:border-indigo-500/60 dark:bg-indigo-500/5"
                    : "border-zinc-200 dark:border-zinc-800"
                } ${!card.allowed ? "opacity-50" : ""}`}
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-medium">{card.name}</h2>
                  <div className="flex gap-1.5">
                    {card.recommended && (
                      <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                        recommended
                      </span>
                    )}
                    <span className="rounded-full bg-zinc-200/70 px-2 py-0.5 text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      {card.quantization}
                    </span>
                  </div>
                </div>
                <p className="mt-0.5 text-xs text-zinc-400">
                  {formatGb(card.sizeBytes)} · needs ≥{card.minRamGb} GB RAM
                </p>
                <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">{card.description}</p>

                <div className="mt-3">
                  {dl ? (
                    <div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                        <div className="h-full rounded-full bg-indigo-500 transition-all" style={{ width: `${Math.min(100, dl.percent)}%` }} />
                      </div>
                      <p className="mt-1 text-[11px] text-zinc-500">
                        {dl.percent.toFixed(1)}% · {formatGb(dl.downloadedBytes)} / {formatGb(dl.totalBytes)} · {formatSpeed(dl.bytesPerSecond)}
                      </p>
                    </div>
                  ) : card.downloaded ? (
                    card.active ? (
                      <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Active
                      </span>
                    ) : (
                      <button
                        onClick={() => onActivate(card.id)}
                        disabled={activating}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {activating ? "Loading…" : "Load model"}
                      </button>
                    )
                  ) : (
                    <button
                      onClick={() => onDownload(card.id)}
                      disabled={!card.allowed}
                      className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400 dark:disabled:bg-zinc-800 dark:disabled:text-zinc-600"
                    >
                      <Download size={12} />
                      {card.allowed ? `Download ${formatGb(card.sizeBytes)}` : "Not for this machine"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-200 pt-5 dark:border-zinc-800">
          <button
            onClick={onUseApiKey}
            className="flex items-center gap-1.5 text-sm text-indigo-600 hover:underline dark:text-indigo-300"
          >
            <KeyRound size={14} /> Use an API key instead (OpenRouter)
          </button>
          <button
            onClick={onEnter}
            disabled={!anyDownloaded}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            Continue →
          </button>
        </div>
      </div>
    </div>
  );
}
