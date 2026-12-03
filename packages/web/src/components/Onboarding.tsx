import { formatGb, formatSpeed } from "../api";
import type { DownloadProgress, HardwareResponse } from "../types";

interface Props {
  hw: HardwareResponse;
  progress: Record<string, DownloadProgress>;
  activating: boolean;
  onDownload: (modelId: string) => void;
  onActivate: (modelId: string) => void;
  onEnter: () => void;
}

const GPU_LABEL: Record<string, string> = {
  metal: "Metal",
  cuda: "CUDA",
  vulkan: "Vulkan",
  cpu: "CPU only",
};

export function Onboarding({ hw, progress, activating, onDownload, onActivate, onEnter }: Props) {
  const anyDownloaded = hw.cards.some((c) => c.downloaded);

  return (
    <div className="mx-auto flex min-h-full max-w-3xl flex-col justify-center px-6 py-12">
      <header className="mb-8">
        <h1 className="text-3xl font-semibold tracking-tight">localcrew</h1>
        <p className="mt-1 text-zinc-400">
          A private 3-agent crew running entirely on your machine. Pick a model to get started.
        </p>
      </header>

      <div className="mb-6 rounded-xl border border-zinc-800 bg-zinc-900/60 px-5 py-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="font-medium">{hw.cpuModel}</span>
          <span className="text-zinc-500">•</span>
          <span>{hw.totalRamGb} GB {hw.isAppleSilicon ? "unified memory" : "RAM"}</span>
          <span className="text-zinc-500">•</span>
          <span>{GPU_LABEL[hw.gpuBackend]}</span>
          <span className="text-zinc-500">•</span>
          <span className="text-zinc-400">{hw.osLabel} ({hw.arch})</span>
        </div>
        <p className="mt-2 text-sm text-indigo-300/90">{hw.selection.reason}</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        {hw.cards.map((card) => {
          const dl = progress[card.id];
          return (
            <div
              key={card.id}
              className={`rounded-xl border p-5 transition-colors ${
                card.recommended
                  ? "border-indigo-500/60 bg-indigo-500/5"
                  : "border-zinc-800 bg-zinc-900/60"
              } ${!card.allowed ? "opacity-50" : ""}`}
            >
              <div className="flex items-center justify-between">
                <h2 className="font-medium">{card.name}</h2>
                <div className="flex gap-1.5">
                  {card.recommended && (
                    <span className="rounded-full bg-indigo-500/20 px-2 py-0.5 text-xs text-indigo-300">
                      recommended
                    </span>
                  )}
                  <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                    {card.quantization}
                  </span>
                </div>
              </div>
              <p className="mt-1 text-xs text-zinc-500">
                {formatGb(card.sizeBytes)} download · needs ≥{card.minRamGb} GB RAM
              </p>
              <p className="mt-2 text-sm text-zinc-400">{card.description}</p>

              <div className="mt-4">
                {dl ? (
                  <div>
                    <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full rounded-full bg-indigo-500 transition-all"
                        style={{ width: `${Math.min(100, dl.percent)}%` }}
                      />
                    </div>
                    <p className="mt-1.5 text-xs text-zinc-400">
                      {dl.percent.toFixed(1)}% · {formatGb(dl.downloadedBytes)} / {formatGb(dl.totalBytes)} ·{" "}
                      {formatSpeed(dl.bytesPerSecond)}
                    </p>
                  </div>
                ) : card.downloaded ? (
                  card.active ? (
                    <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-3 py-2 text-sm text-emerald-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> Active
                    </span>
                  ) : (
                    <button
                      onClick={() => onActivate(card.id)}
                      disabled={activating}
                      className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {activating ? "Loading…" : "Load model"}
                    </button>
                  )
                ) : (
                  <button
                    onClick={() => onDownload(card.id)}
                    disabled={!card.allowed}
                    className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
                  >
                    {card.allowed ? `Download ${formatGb(card.sizeBytes)}` : "Not for this machine"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-8 flex items-center justify-between">
        <p className="text-xs text-zinc-500">
          Models stream from Hugging Face into ~/.localcrew/models and resume if interrupted.
        </p>
        <button
          onClick={onEnter}
          disabled={!anyDownloaded}
          className="rounded-lg border border-zinc-700 px-4 py-2 text-sm hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Enter workspace →
        </button>
      </div>
    </div>
  );
}
