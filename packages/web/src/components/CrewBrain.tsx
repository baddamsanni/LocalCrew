import { Brain, Check, ChevronDown, Cloud, Cpu, Download, Plus, Settings, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, formatGb, formatSpeed } from "../api";
import {
  CLOUD_SERVICES,
  type CloudService,
  type DownloadProgress,
  type EngineStatus,
  type ModelCard,
  type ModelSettings,
  type ProviderId,
  type ProviderInfo,
} from "../types";

export interface CloudCfg {
  service: CloudService;
  model: string;
  models: string[];
  hasKey: boolean;
}

interface Props {
  providers: ProviderInfo[];
  cloud: CloudCfg;
  cards: ModelCard[];
  progress: Record<string, DownloadProgress>;
  engineStatus: EngineStatus;
  onSelectProvider: (id: ProviderId) => void;
  onSwitchModel: (modelId: string) => void;
  onDownloadModel: (modelId: string) => void;
  onUnloadModel: () => void;
  onSaveCloud: (patch: {
    openrouterService?: string;
    openrouterModel?: string;
    openrouterModelAdd?: string;
  }) => void;
  onOpenSettings: () => void;
  modelSettings: Record<string, ModelSettings>;
  onSaveModelSettings: (modelId: string, patch: ModelSettings) => void;
  onReloadModel: (id: string) => void;
  onRegisterModel: (input: { path?: string; url?: string; label?: string }) => void;
  onRemoveModel: (id: string) => void;
}

const CTX_STEPS = [4096, 8192, 16384, 32768, 65536, 131072, 196608, 270336];
const fmtCtx = (n: number) => (n >= 1024 ? `${n / 1024}K` : `${n}`);
/** Slider position for a stored contextSize — nearest step at-or-below it. */
const ctxStepIndex = (n: number) => CTX_STEPS.reduce((acc, v, i) => (v <= n ? i : acc), 0);

/** Inline slider row for the model parameters drawer. */
function Slider(props: {
  label: string;
  value: string;
  hint?: string;
  min: number;
  max: number;
  step: number;
  raw: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="px-1 py-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-zinc-600 dark:text-zinc-300">{props.label}</span>
        <span className="font-medium tabular-nums text-zinc-800 dark:text-zinc-100">{props.value}</span>
      </div>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.raw}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className="mt-1 w-full accent-indigo-600"
      />
      {props.hint && <p className="text-[10px] text-zinc-400">{props.hint}</p>}
    </div>
  );
}

/** Gear ⚙ drawer — per-model inference sliders persisted to config.json. */
function ModelParams(props: {
  modelId: string;
  /** Model is the currently loaded local GGUF. */
  loaded: boolean;
  settings: ModelSettings | undefined;
  /** Native trained context — values above this are clamped by the engine. */
  trainContextSize?: number;
  onSave: (patch: ModelSettings) => void;
  onReload: () => void;
}) {
  const base = { contextSize: 16384, maxTokens: 2048, temperature: 0.7, compactAt: 80, ...props.settings };
  const [d, setD] = useState(base);
  useEffect(() => setD(base), [props.modelId, props.settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty =
    d.contextSize !== base.contextSize ||
    d.maxTokens !== base.maxTokens ||
    d.temperature !== base.temperature ||
    d.compactAt !== base.compactAt;
  const ctxChanged = props.loaded && d.contextSize !== base.contextSize;
  const kvGb = ((d.contextSize / 4096) * 0.1).toFixed(1);
  return (
    <div className="mx-1 mb-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-800/60">
      <Slider
        label="Context window"
        value={`${fmtCtx(d.contextSize)} tokens`}
        hint={
          props.trainContextSize && d.contextSize > props.trainContextSize
            ? `Exceeds trained ${fmtCtx(props.trainContextSize)} — clamped at runtime`
            : `~${kvGb} GB KV cache`
        }
        min={0}
        max={CTX_STEPS.length - 1}
        step={1}
        raw={ctxStepIndex(d.contextSize)}
        onChange={(i) => setD({ ...d, contextSize: CTX_STEPS[i] })}
      />
      {props.trainContextSize && d.contextSize > props.trainContextSize && (
        <p className="px-1 pb-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">
          This model was trained at {fmtCtx(props.trainContextSize)} tokens — larger windows extrapolate
          and degrade recall. The engine clamps to {fmtCtx(props.trainContextSize)}.
        </p>
      )}
      <Slider
        label="Max response tokens"
        value={`${d.maxTokens}`}
        hint="Up to 24K — longer generations take proportionally longer"
        min={512}
        max={24576}
        step={256}
        raw={d.maxTokens}
        onChange={(v) => setD({ ...d, maxTokens: v })}
      />
      <Slider
        label="Temperature"
        value={d.temperature.toFixed(2)}
        min={0}
        max={1.5}
        step={0.05}
        raw={d.temperature}
        onChange={(v) => setD({ ...d, temperature: v })}
      />
      <Slider
        label="Auto-compact context at"
        value={`${d.compactAt}%`}
        hint="Older turns are trimmed/summarized past this fill level"
        min={60}
        max={95}
        step={5}
        raw={d.compactAt}
        onChange={(v) => setD({ ...d, compactAt: v })}
      />
      <button
        disabled={!dirty}
        onClick={() => {
          props.onSave(d);
          if (ctxChanged) props.onReload();
        }}
        className="mb-1 mt-1 w-full rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
      >
        {ctxChanged ? "Apply & Reload Model" : "Apply"}
      </button>
    </div>
  );
}

/**
 * Unified CREW BRAIN selector — one top-bar dropdown with a segmented
 * Local Model / Cloud API toggle, saved cloud models, and inline `+` add.
 */
export function CrewBrain(props: Props) {
  const [open, setOpen] = useState(false);
  const active = props.providers.find((p) => p.active);
  const [seg, setSeg] = useState<"local" | "cloud">(active?.id === "local" ? "local" : "cloud");
  const [adding, setAdding] = useState(false);
  const [newModel, setNewModel] = useState("");
  const [paramsFor, setParamsFor] = useState<string | null>(null);
  const [addingLocal, setAddingLocal] = useState(false);
  const [localPath, setLocalPath] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const busy = props.engineStatus === "loading" || props.engineStatus === "preparing";

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  useEffect(() => {
    setSeg(active?.id === "local" ? "local" : "cloud");
  }, [active?.id]);

  const pickCloudModel = (m: string) => {
    props.onSaveCloud({ openrouterModel: m });
    props.onSelectProvider("openrouter");
  };

  /** One model row — shared by preset and custom/external sections. */
  const renderCard = (card: ModelCard) => {
    const dl = props.progress[card.id];
    const loaded = card.active;
    return (
      <div key={card.id}>
        <div className="flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium" title={card.custom ? card.description : undefined}>
                {card.name}
              </span>
              <span className="text-xs text-zinc-400">
                {card.custom ? formatGb(card.sizeBytes) : card.quantization}
              </span>
              {loaded && active?.id === "local" && <Check size={13} className="text-emerald-500" />}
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
                {card.custom
                  ? card.description
                  : card.downloaded
                    ? "downloaded"
                    : `${formatGb(card.sizeBytes)} download`}
                {!card.custom && !card.allowed && " · not for this machine"}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {card.downloaded && (
              <button
                onClick={() => setParamsFor((p) => (p === card.id ? null : card.id))}
                className={`rounded-md p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-700 ${
                  paramsFor === card.id ? "text-indigo-500" : "text-zinc-400"
                }`}
                title="Model parameters"
              >
                <SlidersHorizontal size={13} />
              </button>
            )}
            {card.custom && (
              <button
                onClick={() => props.onRemoveModel(card.id)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-red-500 dark:hover:bg-zinc-700"
                title="Remove from list (file on disk is untouched)"
              >
                <X size={13} />
              </button>
            )}
            {card.downloaded ? (
              <button
                onClick={() => {
                  if (!loaded) props.onSwitchModel(card.id);
                  props.onSelectProvider("local");
                }}
                disabled={busy || (loaded && active?.id === "local")}
                className="shrink-0 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {loaded ? (active?.id === "local" ? "In use" : "Use") : "Load"}
              </button>
            ) : (
              card.allowed &&
              !dl && (
                <button
                  onClick={() => props.onDownloadModel(card.id)}
                  className="flex shrink-0 items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  <Download size={12} /> Get
                </button>
              )
            )}
          </div>
        </div>
        {paramsFor === card.id && (
          <ModelParams
            modelId={card.id}
            loaded={loaded}
            settings={props.modelSettings[card.id]}
            trainContextSize={card.trainContextSize}
            onSave={(patch) => props.onSaveModelSettings(card.id, patch)}
            onReload={() => props.onReloadModel(card.id)}
          />
        )}
      </div>
    );
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm shadow-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        title="Choose which brain the crew uses"
      >
        <Brain size={15} className={active?.ready ? "text-indigo-500" : "text-zinc-400"} />
        <span className="max-w-56 truncate">
          {busy ? "Loading model…" : active ? (active.ready ? active.modelName : `${active.modelName} · not loaded`) : "CREW BRAIN"}
        </span>
        <span
          className={`h-2 w-2 rounded-full ${active?.ready ? "bg-emerald-500" : busy ? "bg-amber-400 animate-pulse" : "bg-zinc-300 dark:bg-zinc-600"}`}
        />
        <ChevronDown size={14} className="text-zinc-400" />
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-zinc-200 bg-white p-2 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
          <p className="px-3 pb-1.5 pt-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Crew brain
          </p>

          {/* Segmented Local / Cloud toggle */}
          <div className="mx-1 mb-1 flex rounded-lg border border-zinc-200 bg-zinc-100 p-0.5 dark:border-zinc-700 dark:bg-zinc-800/80">
            {(
              [
                { id: "local" as const, label: "Local Model", Icon: Cpu },
                { id: "cloud" as const, label: "Cloud API", Icon: Cloud },
              ]
            ).map((s) => (
              <button
                key={s.id}
                onClick={() => setSeg(s.id)}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                  seg === s.id
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-950 dark:text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <s.Icon size={13} /> {s.label}
              </button>
            ))}
          </div>

          {seg === "local" ? (
            <>
              {props.cards.filter((c) => !c.custom).map(renderCard)}
              <p className="px-3 pt-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Custom / External Local Models
              </p>
              {props.cards.filter((c) => c.custom).map(renderCard)}
              {addingLocal ? (
                <form
                  className="mx-1 mt-1 space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-700 dark:bg-zinc-800/60"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const v = localPath.trim();
                    if (!v) return;
                    props.onRegisterModel(v.startsWith("http") ? { url: v } : { path: v });
                    setLocalPath("");
                    setAddingLocal(false);
                  }}
                >
                  <input
                    autoFocus
                    value={localPath}
                    onChange={(e) => setLocalPath(e.target.value)}
                    placeholder="~/Downloads/model.gguf or https://…/model.gguf"
                    className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        void api
                          .pickGguf()
                          .then((r) => setLocalPath(r.path))
                          .catch(() => undefined)
                      }
                      className="flex-1 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-700"
                    >
                      Browse…
                    </button>
                    <button
                      type="submit"
                      disabled={!localPath.trim()}
                      className="flex-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      Add model
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  onClick={() => setAddingLocal(true)}
                  className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-indigo-600 hover:bg-zinc-100 dark:text-indigo-400 dark:hover:bg-zinc-800/60"
                >
                  <Plus size={13} /> Add local .gguf model
                </button>
              )}
              {props.cards.some((c) => c.downloaded) && (
                <button
                  onClick={props.onUnloadModel}
                  className="mt-1 w-full rounded-lg px-3 py-2 text-left text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"
                >
                  Unload model (free memory)
                </button>
              )}
            </>
          ) : (
            <>
              {/* Cloud service picker */}
              <div className="px-1 pb-1">
                <select
                  value={props.cloud.service}
                  onChange={(e) => props.onSaveCloud({ openrouterService: e.target.value })}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  {(Object.keys(CLOUD_SERVICES) as CloudService[]).map((s) => (
                    <option key={s} value={s}>
                      {CLOUD_SERVICES[s].label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Saved models + inline add */}
              <div className="flex items-center justify-between px-3 py-1">
                <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">Models</span>
                <button
                  onClick={() => setAdding((a) => !a)}
                  className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                  title="Add a model id"
                >
                  <Plus size={14} />
                </button>
              </div>
              {adding && (
                <form
                  className="mx-1 mb-1 flex gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const m = newModel.trim();
                    if (!m) return;
                    props.onSaveCloud({ openrouterModelAdd: m });
                    props.onSelectProvider("openrouter");
                    setNewModel("");
                    setAdding(false);
                  }}
                >
                  <input
                    autoFocus
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    placeholder="provider/model-id"
                    className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <button
                    type="submit"
                    disabled={!newModel.trim()}
                    className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    Add
                  </button>
                </form>
              )}
              {props.cloud.models.map((m) => (
                <div key={m}>
                  <div
                    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60 ${
                      m === props.cloud.model && active?.id === "openrouter" ? "bg-indigo-50 dark:bg-indigo-500/10" : ""
                    }`}
                  >
                    <button onClick={() => pickCloudModel(m)} className="min-w-0 flex-1 truncate text-left">
                      {m}
                    </button>
                    <span className="flex shrink-0 items-center gap-1">
                      {m === props.cloud.model && active?.id === "openrouter" && (
                        <Check size={14} className="shrink-0 text-indigo-500" />
                      )}
                      <button
                        onClick={() => setParamsFor((p) => (p === m ? null : m))}
                        className={`rounded-md p-1.5 hover:bg-zinc-200 dark:hover:bg-zinc-700 ${
                          paramsFor === m ? "text-indigo-500" : "text-zinc-400"
                        }`}
                        title="Model parameters"
                      >
                        <SlidersHorizontal size={13} />
                      </button>
                    </span>
                  </div>
                  {paramsFor === m && (
                    <ModelParams
                      modelId={m}
                      loaded={false}
                      settings={props.modelSettings[m]}
                      onSave={(patch) => props.onSaveModelSettings(m, patch)}
                      onReload={() => undefined}
                    />
                  )}
                </div>
              ))}
              {!props.cloud.hasKey && (
                <p className="px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400">
                  Add an API key in Settings to use cloud models.
                </p>
              )}
            </>
          )}

          <button
            onClick={() => {
              setOpen(false);
              props.onOpenSettings();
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
