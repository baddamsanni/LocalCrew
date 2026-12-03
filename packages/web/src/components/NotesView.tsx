import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { Note, NoteMeta } from "../types";

marked.setOptions({ gfm: true, breaks: true });

interface Props {
  refreshKey: number; // bump to re-fetch list
}

export function NotesView({ refreshKey }: Props) {
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState<NoteMeta[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [dir, setDir] = useState("");
  const [selected, setSelected] = useState<Note | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void api.notes({ q: q || undefined, tag: tag || undefined, date: date || undefined }).then((r) => {
      setNotes(r.notes);
      setTags(r.tags);
      setDir(r.dir);
    });
  }, [q, tag, date, refreshKey]);

  const open = (file: string) => void api.note(file).then((r) => setSelected(r.note));

  const html = useMemo(() => {
    if (!selected) return "";
    const body = selected.content.replace(/^---\n[\s\S]*?\n---\n?/, "");
    return DOMPurify.sanitize(marked.parse(body, { async: false }));
  }, [selected]);

  const copy = async () => {
    if (!selected) return;
    await navigator.clipboard.writeText(selected.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const exportMd = () => {
    if (!selected) return;
    const blob = new Blob([selected.content], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = selected.file;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-80 shrink-0 flex-col border-r border-zinc-200 dark:border-zinc-800">
        <div className="space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search notes…"
            className="w-full rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
          <div className="flex gap-2">
            <select
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              className="flex-1 rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900 px-2 py-1.5 text-xs outline-none"
            >
              <option value="">All tags</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900 px-2 py-1.5 text-xs outline-none [color-scheme:dark]"
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {notes.length === 0 ? (
            <p className="p-3 text-xs text-zinc-600">No notes yet — the crew writes one after every completed run.</p>
          ) : (
            notes.map((n) => (
              <button
                key={n.file}
                onClick={() => open(n.file)}
                className={`mb-1.5 w-full rounded-lg border px-3 py-2.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800/60 ${
                  selected?.file === n.file ? "border-indigo-400/60 bg-indigo-50 dark:border-indigo-600/60 dark:bg-indigo-500/5" : "border-zinc-200 bg-white dark:border-zinc-800/70 dark:bg-zinc-900/40"
                }`}
              >
                <p className="truncate text-sm font-medium">{n.title}</p>
                <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">{n.excerpt}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  <span className="text-xs text-zinc-600">{n.date}</span>
                  {n.tags.map((t) => (
                    <span key={t} className="rounded-full bg-zinc-200 px-1.5 dark:bg-zinc-800 py-0.5 text-[10px] text-zinc-400">
                      {t}
                    </span>
                  ))}
                </div>
              </button>
            ))
          )}
        </div>
        <div className="border-t border-zinc-200 dark:border-zinc-800 p-2">
          <button
            onClick={() => void api.revealWorkspace()}
            className="w-full rounded-lg px-3 py-2 text-left text-xs text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"
            title={dir}
          >
            Reveal workspace folder…
          </button>
        </div>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto">
        {selected ? (
          <div className="mx-auto max-w-2xl px-8 py-6">
            <div className="mb-4 flex items-start justify-between gap-4">
              <div>
                <h1 className="text-xl font-semibold">{selected.title}</h1>
                <p className="mt-1 text-xs text-zinc-500">
                  {selected.date} · {selected.model} · agents: {selected.agents.join(", ")}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                <button onClick={() => void copy()} className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">
                  {copied ? "Copied ✓" : "Copy"}
                </button>
                <button onClick={exportMd} className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">
                  Export .md
                </button>
              </div>
            </div>
            <article
              className="prose prose-sm dark:prose-invert max-w-none prose-pre:bg-zinc-100 dark:prose-pre:bg-zinc-900 prose-pre:border prose-pre:border-zinc-200 dark:prose-pre:border-zinc-800 prose-headings:font-semibold"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center">
            <p className="text-sm text-zinc-600">Select a note to read it.</p>
          </div>
        )}
      </div>
    </div>
  );
}
