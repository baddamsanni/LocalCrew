import { BookOpen, FileText, FileSearch, FolderOpen, Lock, Newspaper, Plus, Trash2, X, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { Mode, Skill, SkillInput } from "../types";

const ICONS: Record<string, React.ReactNode> = {
  "file-text": <FileText size={15} />,
  "file-search": <FileSearch size={15} />,
  folder: <FolderOpen size={15} />,
  "book-open": <BookOpen size={15} />,
  newspaper: <Newspaper size={15} />,
};

const MODE_LABEL: Record<Mode, string> = { qa: "Q&A", agent: "Agent", builder: "Builder" };

/** `{{name}}` interpolation — mirrors the server-side helper. */
export function interpolatePrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_m, name: string) => vars[name] ?? `{{${name}}}`);
}

interface Props {
  open: boolean;
  onClose: () => void;
  skills: Skill[] | null;
  onSkillsChanged: () => void;
  /** Run a skill — prompt is already interpolated; mode is the skill's mode. */
  onRun: (prompt: string, mode: Mode) => void;
  /** Optional skill to jump straight to (inputs form or run). */
  initialSkillId?: string;
}

type View = "grid" | "inputs" | "create";

const inputCls =
  "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950";

export function SkillsModal({ open, onClose, skills, onSkillsChanged, onRun, initialSkillId }: Props) {
  const [view, setView] = useState<View>("grid");
  const [active, setActive] = useState<Skill | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Create-skill form state.
  const [cTitle, setCTitle] = useState("");
  const [cDesc, setCDesc] = useState("");
  const [cMode, setCMode] = useState<Mode>("agent");
  const [cLocal, setCLocal] = useState(false);
  const [cPrompt, setCPrompt] = useState("");

  useEffect(() => {
    if (!open) return;
    setView("grid");
    setActive(null);
    setValues({});
    setError(null);
    if (initialSkillId && skills) {
      const s = skills.find((x) => x.id === initialSkillId);
      if (s) pick(s);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSkillId, skills]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const pick = (s: Skill) => {
    if (s.locked) return;
    setActive(s);
    setValues(Object.fromEntries(s.inputs.map((i) => [i.name, i.default ?? ""])));
    setError(null);
    setView(s.inputs.length ? "inputs" : "grid");
    if (!s.inputs.length) runSkill(s, {});
  };

  const runSkill = (s: Skill, vars: Record<string, string>) => {
    if (s.locked) return;
    const missing = s.inputs.filter((i) => i.required && !vars[i.name]?.trim());
    if (missing.length) {
      setError(`Missing required field${missing.length > 1 ? "s" : ""}: ${missing.map((i) => i.label ?? i.name).join(", ")}`);
      return;
    }
    onRun(interpolatePrompt(s.prompt, vars), s.mode);
    onClose();
  };

  const createSkill = async () => {
    const id = cTitle.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
    if (!id) return setError("Title is required (used to derive the skill id)");
    if (!cPrompt.trim()) return setError("Prompt template is required");
    // Auto-derive inputs from {{placeholder}} names in the prompt template.
    const inputs = [...new Set([...cPrompt.matchAll(/\{\{\s*([\w-]+)\s*\}\}/g)].map((m) => m[1]))].map((name) => ({
      name,
      label: name,
      type: "text",
      required: true,
    }));
    setBusy(true);
    setError(null);
    try {
      await api.saveSkill({
        id,
        title: cTitle.trim(),
        description: cDesc.trim() || undefined,
        mode: cMode,
        requiresLocalBrain: cLocal,
        inputs,
        prompt: cPrompt.trim(),
      });
      setCTitle("");
      setCDesc("");
      setCPrompt("");
      setView("grid");
      onSkillsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeSkill = async (id: string) => {
    setBusy(true);
    try {
      await api.deleteSkill(id);
      onSkillsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const card = (s: Skill) => (
    <button
      key={s.id}
      onClick={() => pick(s)}
      disabled={s.locked}
      className="group flex flex-col items-start gap-1.5 rounded-xl border border-zinc-200 bg-white p-3.5 text-left transition hover:border-indigo-300 hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900/60 dark:hover:border-indigo-500/40"
    >
      <span className="flex w-full items-center justify-between">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">
          {ICONS[s.icon ?? ""] ?? <Zap size={15} />}
        </span>
        <span className="flex items-center gap-1">
          <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-wide text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
            {MODE_LABEL[s.mode]}
          </span>
          {s.locked ? (
            <Lock size={12} className="text-amber-500" />
          ) : s.custom ? (
            <button
              onClick={(e) => {
                e.stopPropagation();
                void removeSkill(s.id);
              }}
              className="rounded p-0.5 text-zinc-300 hover:text-rose-500 dark:text-zinc-600"
              title="Delete custom skill"
            >
              <Trash2 size={12} />
            </button>
          ) : null}
        </span>
      </span>
      <span className="text-[13px] font-medium leading-tight">{s.title}</span>
      {s.description && <span className="line-clamp-2 text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{s.description}</span>}
      {s.locked && <span className="text-[10px] text-amber-600 dark:text-amber-400">Requires a local brain</span>}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <Zap size={15} className="text-indigo-500" />
            <h2 className="text-sm font-semibold">
              {view === "grid" ? "1-Click Skills" : view === "inputs" ? active?.title : "Create Skill"}
            </h2>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800">
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {error && <p className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-600 dark:bg-rose-500/10 dark:text-rose-400">{error}</p>}

          {view === "grid" && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {(skills ?? []).map(card)}
              <button
                onClick={() => {
                  setView("create");
                  setError(null);
                }}
                className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-zinc-300 p-4 text-zinc-400 transition hover:border-indigo-400 hover:text-indigo-500 dark:border-zinc-700 dark:hover:border-indigo-500/50"
              >
                <Plus size={18} />
                <span className="text-xs font-medium">Create Skill</span>
                <span className="text-[10px]">Save a recurring workflow as .md</span>
              </button>
            </div>
          )}

          {view === "inputs" && active && (
            <div className="space-y-3">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {active.description ?? "Fill in the fields, then run."} Runs in <b>{MODE_LABEL[active.mode]}</b> mode.
              </p>
              {active.inputs.map((inp: SkillInput) => (
                <label key={inp.name} className="block">
                  <span className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    {inp.label ?? inp.name}
                    {inp.required && <span className="text-rose-500"> *</span>}
                  </span>
                  <input
                    value={values[inp.name] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [inp.name]: e.target.value }))}
                    placeholder={inp.default ?? ""}
                    className={inputCls}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") runSkill(active, values);
                    }}
                  />
                </label>
              ))}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  onClick={() => setView("grid")}
                  className="rounded-lg border border-zinc-300 px-3.5 py-2 text-sm text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  Back
                </button>
                <button
                  onClick={() => runSkill(active, values)}
                  className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
                >
                  <Zap size={14} /> Run Skill
                </button>
              </div>
            </div>
          )}

          {view === "create" && (
            <div className="space-y-3">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Skills are Markdown files with YAML frontmatter — they sync across devices via{" "}
                <code className="font-mono">~/.localcrew/skills/</code> and can be shared as single-file PRs.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">Title *</span>
                  <input value={cTitle} onChange={(e) => setCTitle(e.target.value)} placeholder="Tailor my resume" className={inputCls} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">Mode</span>
                  <select value={cMode} onChange={(e) => setCMode(e.target.value as Mode)} className={inputCls}>
                    <option value="qa">Q&A</option>
                    <option value="agent">Agent</option>
                    <option value="builder">Builder</option>
                  </select>
                </label>
              </div>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">Description</span>
                <input value={cDesc} onChange={(e) => setCDesc(e.target.value)} placeholder="What this workflow does" className={inputCls} />
              </label>
              <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                <input type="checkbox" checked={cLocal} onChange={(e) => setCLocal(e.target.checked)} className="h-3.5 w-3.5 accent-indigo-600" />
                Requires local brain (locks on cloud APIs — for file/system tools)
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  Prompt template * <span className="font-normal text-zinc-400">— use {"{{field}}"} placeholders matched to inputs below… or just write the prompt</span>
                </span>
                <textarea
                  value={cPrompt}
                  onChange={(e) => setCPrompt(e.target.value)}
                  rows={6}
                  placeholder={"Scrape {{jobUrl}}, find {{resumeFile}} in my Downloads, tailor it to the role, save a copy and show the diff."}
                  className={`${inputCls} resize-y font-mono text-xs`}
                />
              </label>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  onClick={() => setView("grid")}
                  className="rounded-lg border border-zinc-300 px-3.5 py-2 text-sm text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  Back
                </button>
                <button
                  onClick={() => void createSkill()}
                  disabled={busy}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  {busy ? "Saving…" : "Save Skill"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
