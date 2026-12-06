import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memoryStats } from "../hardware.js";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  result?: string;
  error?: string;
  /** Optional rich payload for the Workbench "Preview & Diff" tab. */
  preview?: {
    kind: "docx-diff";
    path: string;
    backupPath?: string;
    beforeText: string;
    afterText: string;
    title?: string;
  };
  /** Optional downloadable file card emitted as `file_ready` (edit_attached_document). */
  fileReady?: {
    fileId: string;
    filename: string;
    sizeBytes: number;
    downloadUrl: string;
    diffSummary?: string;
    beforeText?: string;
    afterText?: string;
    /** Original on-disk path for in-place edits — powers "Reveal in Finder". */
    revealPath?: string;
  };
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_RESULTS = 40;
const MAX_WALK_ENTRIES = 5000;
const MAX_DEPTH = 5;
const SKIP_DIRS = new Set(["node_modules", ".git", ".Trash", "Library"]);

const escXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const unescXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Extract the concatenated <w:t> text of every <w:p> paragraph. */
function paragraphTexts(docXml: string): string[] {
  const paras: string[] = [];
  for (const pm of docXml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    const runs = [...pm[0].matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)];
    paras.push(runs.map((r) => unescXml(r[1])).join(""));
  }
  return paras;
}

export function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return path.join(os.homedir(), p.slice(1));
  return p;
}

/**
 * Resolve symlinks for the deepest existing ancestor — the target itself may
 * not exist yet, but a symlinked parent dir must still resolve to its real
 * location so `..`/symlink traversal can't escape the allowlist.
 */
export function realResolvePath(p: string): string {
  let resolved = path.resolve(expandHome(p));
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(resolved);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(resolved);
      if (parent === resolved) return resolved; // filesystem root — give up
      tail.push(path.basename(resolved));
      resolved = parent;
    }
  }
}

/**
 * Normalize model-supplied replacement entries. Small models drift on key
 * names — accept find/replace plus common aliases (old/old_text/search →
 * find; new/new_text → replace). Entries with no usable `find` are dropped.
 */
export function normalizeReplacements(
  raw: unknown,
): Array<{ find: string; replace: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ find: string; replace: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const find = r.find ?? r.old ?? r.old_text ?? r.search ?? r.from;
    const replace = r.replace ?? r.new ?? r.new_text ?? r.to ?? "";
    if (typeof find === "string" && find) out.push({ find, replace: String(replace ?? "") });
  }
  return out;
}

/**
 * Sandboxed file tools for the local agent. Every entry point enforces the
 * allowed-folders allowlist AND the local-brain gate — file access is only
 * legal while a local GGUF model is the active brain.
 */
export class LocalMacTools {
  constructor(
    private opts: {
      /** Approved directories (already expanded). */
      allowedPaths: () => string[];
      /** True only while a local .gguf model is the active, loaded brain. */
      isLocalBrain: () => boolean;
      /** Deliver a document to the paired Telegram chat. */
      sendDocument?: (filePath: string, caption?: string) => Promise<void>;
      /** Folder for automatic pre-edit backups (workspace/backups). */
      backupDir?: () => string;
      /** Folder for downloadable edited copies (workspace/outputs). */
      outputsDir?: () => string;
    },
  ) {}

  /** Resolved, deduplicated allowlist. */
  allowedDirs(): string[] {
    const dirs = this.opts.allowedPaths().map((p) => path.resolve(expandHome(p)));
    return [...new Set(dirs)];
  }

  /** True when `p` resolves inside one of the approved folders. Both sides are
   *  realpath'd so symlinks and `..` segments cannot smuggle a path outside. */
  isAllowed(p: string): boolean {
    const resolved = realResolvePath(p);
    return this.allowedDirs().some((dir) => {
      const realDir = realResolvePath(dir);
      return resolved === realDir || resolved.startsWith(realDir + path.sep);
    });
  }

  private requireLocalBrain(): string | undefined {
    if (this.opts.isLocalBrain()) return undefined;
    return "Local Mac tools are locked while a cloud brain is active — switch the Crew Brain to a local GGUF model so your Mac files never leave this computer";
  }

  private requireAllowed(p: string): string | undefined {
    if (typeof p !== "string" || !p.trim()) return "path is required";
    if (!this.isAllowed(p)) return `Path is outside the approved folders: ${p}`;
    return undefined;
  }

  // ---- tools ----------------------------------------------------------------

  searchLocalFiles({ query, directory }: { query: string; directory?: string }): ToolResult {
    if (typeof query !== "string" || !query.trim()) return { ok: false, error: "query is required" };
    const roots = directory ? [path.resolve(expandHome(directory))] : this.allowedDirs();
    for (const root of roots) {
      if (!this.isAllowed(root)) return { ok: false, error: `Directory is outside the approved folders: ${root}` };
    }
    const q = query.toLowerCase();
    const hits: string[] = [];
    let walked = 0;

    const walk = (dir: string, depth: number) => {
      if (depth > MAX_DEPTH || walked > MAX_WALK_ENTRIES || hits.length >= MAX_SEARCH_RESULTS) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (++walked > MAX_WALK_ENTRIES || hits.length >= MAX_SEARCH_RESULTS) return;
        if (e.name.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          if (e.name.toLowerCase().includes(q)) hits.push(full);
          walk(full, depth + 1);
        } else if (e.name.toLowerCase().includes(q)) {
          hits.push(full);
        }
      }
    };
    for (const root of roots) walk(root, 0);

    return hits.length
      ? { ok: true, result: hits.map((h) => `- ${h}`).join("\n") }
      : { ok: true, result: `No files matching "${query}" in approved folders.` };
  }

  /**
   * Count and list files in one approved directory — or across every approved
   * folder when `directory` is omitted. Returns exact counts, names, sizes and
   * modified dates so the model reports real numbers, never guesses.
   */
  listOrCountFiles({ directory, recursive = true }: { directory?: string; recursive?: boolean }): ToolResult {
    const roots = directory ? [path.resolve(expandHome(directory))] : this.allowedDirs();
    for (const root of roots) {
      if (!this.isAllowed(root)) return { ok: false, error: `Directory is outside the approved folders: ${root}` };
    }

    // ~2500-token cap: 40 newest files by mtime keeps the payload inside
    // even a 4K-context local model's budget.
    const MAX_LIST = 40;
    const byFolder: Record<string, number> = {};
    const entries_list: Array<{ path: string; size: number; mtime: number }> = [];
    let total = 0;
    let walked = 0;

    const walk = (dir: string, depth: number, root: string) => {
      if (depth > MAX_DEPTH || walked > MAX_WALK_ENTRIES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (++walked > MAX_WALK_ENTRIES) return;
        if (e.name.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          if (recursive) walk(full, depth + 1, root);
          continue;
        }
        total++;
        byFolder[root]++;
        try {
          const st = fs.statSync(full);
          entries_list.push({ path: full, size: st.size, mtime: st.mtimeMs });
        } catch {
          entries_list.push({ path: full, size: 0, mtime: 0 });
        }
      }
    };
    for (const root of roots) {
      byFolder[root] = 0;
      walk(root, 0, root);
    }

    // Newest first — "files from past 2 days" style asks want recency.
    const listing = entries_list
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_LIST)
      .map(
        (f) =>
          `- ${f.path} (${f.size} bytes, modified ${f.mtime ? new Date(f.mtime).toISOString().slice(0, 10) : "?"})`,
      );

    const counts = roots.map((r) => `  ${r}: ${byFolder[r]} files`).join("\n");
    const truncated = total > listing.length ? `\n  …and ${total - listing.length} more (showing newest ${listing.length})` : "";
    return {
      ok: true,
      result:
        `totalFiles: ${total}\nbyFolder:\n${counts}\n` +
        (walked > MAX_WALK_ENTRIES ? "(listing truncated at walk cap)\n" : "") +
        `files (newest first):\n${listing.join("\n")}${truncated}`,
    };
  }

  async readLocalFile({ path: p }: { path: string }): Promise<ToolResult> {
    const err = this.requireAllowed(p);
    if (err) return { ok: false, error: err };
    const resolved = path.resolve(expandHome(p));
    if (resolved.toLowerCase().endsWith(".docx")) return this.readWordDoc({ path: resolved });
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) return { ok: false, error: `${resolved} is a directory` };
      if (stat.size > MAX_READ_BYTES) {
        return { ok: false, error: `File too large to read inline (${(stat.size / 1024 ** 2).toFixed(1)} MB — cap is 512 KB)` };
      }
      const text = fs.readFileSync(resolved, "utf8");
      // ~2500-token snippet cap so a single read can't blow the context window.
      const SNIP = 10_000;
      const body = text.length > SNIP ? `${text.slice(0, SNIP)}\n…[truncated — ${text.length} chars total]` : text;
      return { ok: true, result: `--- ${resolved} (${stat.size} bytes) ---\n${body}` };
    } catch (e) {
      return { ok: false, error: `Cannot read ${resolved}: ${e instanceof Error ? e.message : e}` };
    }
  }

  async sendFileToTelegram({ path: p, caption }: { path: string; caption?: string }): Promise<ToolResult> {
    const err = this.requireAllowed(p);
    if (err) return { ok: false, error: err };
    if (!this.opts.sendDocument) return { ok: false, error: "Telegram is not connected" };
    const resolved = path.resolve(expandHome(p));
    try {
      await this.opts.sendDocument(resolved, caption);
      return { ok: true, result: `Sent ${resolved} to your Telegram chat.` };
    } catch (e) {
      return { ok: false, error: `sendDocument failed: ${e instanceof Error ? e.message : e}` };
    }
  }

  /**
   * Read-only system stats: real RAM usage (hardware.ts helper — Activity
   * Monitor parity) + top memory-consuming apps from a fixed `ps` query.
   * No arbitrary shell input — the command is hardcoded; `limit` is clamped.
   */
  getSystemRamAndTopApps({ limit = 10 }: { limit?: number } = {}): ToolResult {
    const stats = memoryStats();
    const total = stats.totalRamGb;
    const used = stats.usedRamGb;
    const free = Math.round((total - used) * 10) / 10;
    const cap = Math.min(Math.max(Math.trunc(limit) || 10, 1), 25);

    const apps = new Map<string, { memoryMb: number; processCount: number }>();
    try {
      // Sorted by RSS desc. `comm` is the executable name/path — no args needed.
      const out = execFileSync("ps", ["-Aceo", "pid,rss,comm", "-r"], {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of out.split("\n").slice(1)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const rssKb = Number(m[2]);
        if (!(rssKb > 0)) continue;
        // Basename + strip helper/rendered suffixes so "Google Chrome Helper
        // (Renderer)" folds into "Google Chrome".
        const name = path
          .basename(m[3])
          .replace(/\s+Helper.*$/i, "")
          .replace(/\.app$/i, "")
          .trim() || m[3];
        const entry = apps.get(name) ?? { memoryMb: 0, processCount: 0 };
        entry.memoryMb += rssKb / 1024;
        entry.processCount++;
        apps.set(name, entry);
      }
    } catch (e) {
      return { ok: false, error: `ps query failed: ${e instanceof Error ? e.message : e}` };
    }

    const topApps = [...apps.entries()]
      .sort((a, b) => b[1].memoryMb - a[1].memoryMb)
      .slice(0, cap)
      .map(([name, v]) => ({
        name,
        memoryMb: Math.round(v.memoryMb),
        memoryGb: Math.round((v.memoryMb / 1024) * 100) / 100,
        processCount: v.processCount,
      }));

    return {
      ok: true,
      result: JSON.stringify({ totalRamGb: total, usedRamGb: used, freeRamGb: free, topApps }, null, 2),
    };
  }

  // ---- Word (.docx) tools ---------------------------------------------------

  /** Read a .docx: clean text via mammoth + a paragraph-index outline via jszip. */
  async readWordDoc({ path: p }: { path: string }): Promise<ToolResult> {
    const err = this.requireAllowed(p);
    if (err) return { ok: false, error: err };
    const resolved = path.resolve(expandHome(p));
    if (!resolved.toLowerCase().endsWith(".docx")) return { ok: false, error: `${resolved} is not a .docx file` };
    try {
      const mammoth = (await import("mammoth")).default;
      const { value: text } = await mammoth.extractRawText({ path: resolved });
      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(fs.readFileSync(resolved));
      const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
      const paras = paragraphTexts(docXml);
      const outline = paras.map((t, i) => `[${i}] ${t.replace(/\s+/g, " ").slice(0, 140)}`).join("\n");
      return {
        ok: true,
        result: `--- ${resolved} (${paras.length} paragraphs) ---\n${text.trim()}\n\nParagraph index:\n${outline}`,
      };
    } catch (e) {
      return { ok: false, error: `Cannot read ${resolved}: ${e instanceof Error ? e.message : e}` };
    }
  }

  /**
   * Edit a .docx in place via jszip: exact text replacements inside
   * word/document.xml (run-level first, paragraph-merge fallback) plus optional
   * appended paragraphs — original styles/layout preserved. Always writes a
   * timestamped backup under workspace/backups first.
   */
  async editWordDoc({
    path: p,
    replacements = [],
    appendParagraphs = [],
    saveAsNewFile,
  }: {
    path: string;
    replacements?: unknown;
    appendParagraphs?: string[];
    saveAsNewFile?: boolean | string;
  }): Promise<ToolResult> {
    const err = this.requireAllowed(p);
    if (err) return { ok: false, error: err };
    const resolved = path.resolve(expandHome(p));
    if (!resolved.toLowerCase().endsWith(".docx")) return { ok: false, error: `${resolved} is not a .docx file` };
    const reps = normalizeReplacements(replacements);
    if (!reps.length && !appendParagraphs.length) {
      return { ok: false, error: "Nothing to do — pass replacements[] and/or appendParagraphs[]" };
    }

    try {
      // Safety backup before touching the original.
      const backupDir = this.opts.backupDir?.();
      let backupPath: string | undefined;
      if (backupDir) {
        fs.mkdirSync(backupDir, { recursive: true });
        backupPath = path.join(
          backupDir,
          `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(resolved)}`,
        );
        fs.copyFileSync(resolved, backupPath);
      }

      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(fs.readFileSync(resolved));
      const file = zip.file("word/document.xml");
      if (!file) return { ok: false, error: `${resolved} has no word/document.xml (not a valid .docx)` };
      let docXml = await file.async("string");
      const beforeText = paragraphTexts(docXml).join("\n");

      const summary: string[] = [];
      const docXmlBefore = docXml;
      let appliedCount = 0;
      for (const r of reps) {
        const findEsc = escXml(r.find);
        let count = 0;

        // Pass 1: run-level replace (keeps inline formatting intact).
        docXml = docXml.replace(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g, (full, inner: string) => {
          if (!inner.includes(findEsc)) return full;
          count++;
          return full.replace(inner, inner.split(findEsc).join(escXml(r.replace ?? "")));
        });

        // Pass 2: paragraph-merge fallback for finds split across runs.
        if (count === 0) {
          docXml = docXml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (para) => {
            const runs = [...para.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)];
            if (!runs.length) return para;
            const text = runs.map((m) => unescXml(m[1])).join("");
            if (!text.includes(r.find)) return para;
            count++;
            const merged = text.split(r.find).join(r.replace ?? "");
            let first = true;
            return para.replace(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g, (full) => {
              if (!first) return full.replace(/<w:t([^>]*)>[\s\S]*?<\/w:t>/, "<w:t$1></w:t>");
              first = false;
              return full.replace(
                /<w:t([^>]*)>[\s\S]*?<\/w:t>/,
                `<w:t$1${/xml:space/.test(full) ? "" : ' xml:space="preserve"'}>${escXml(merged)}</w:t>`,
              );
            });
          });
        }
        appliedCount += count;
        summary.push(`"${r.find}" → "${r.replace ?? ""}": ${count} replacement${count === 1 ? "" : "s"}`);
      }

      // Never report false success: replacements were requested but nothing
      // matched and nothing was appended — the file would be byte-identical.
      if (reps.length > 0 && (appliedCount === 0 || docXml === docXmlBefore) && !appendParagraphs.length) {
        return {
          ok: false,
          error: `No matching text found in ${path.basename(resolved)} — none of the ${reps.length} replacement(s) applied; file was not modified. Check the exact wording (whitespace/case) and retry.`,
        };
      }

      if (appendParagraphs.length) {
        const paras = appendParagraphs
          .map((t) => `<w:p><w:r><w:t xml:space="preserve">${escXml(t)}</w:t></w:r></w:p>`)
          .join("");
        if (docXml.includes("<w:sectPr")) docXml = docXml.replace(/<w:sectPr/, `${paras}<w:sectPr`);
        else docXml = docXml.replace(/<\/w:body>/, `${paras}</w:body>`);
        summary.push(`appended ${appendParagraphs.length} paragraph${appendParagraphs.length === 1 ? "" : "s"}`);
      }

      // Output target.
      let target = resolved;
      if (saveAsNewFile) {
        const name =
          typeof saveAsNewFile === "string"
            ? saveAsNewFile
            : `${path.basename(resolved, ".docx")}-edited.docx`;
        target = path.resolve(expandHome(name));
        if (!target.toLowerCase().endsWith(".docx")) target += ".docx";
        if (!this.isAllowed(target)) return { ok: false, error: `Target is outside the approved folders: ${target}` };
      }

      zip.file("word/document.xml", docXml);
      const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      fs.writeFileSync(target, out);
      summary.unshift(`wrote ${target}`);
      if (backupPath) summary.push(`backup: ${backupPath}`);

      // Copy into workspace/outputs so the chat's Word Document Card can offer
      // a "Download Copy" link while the original stays edited in place.
      const outputsDir = this.opts.outputsDir?.();
      let fileReady: ToolResult["fileReady"];
      if (outputsDir) {
        try {
          fs.mkdirSync(outputsDir, { recursive: true });
          const outName = `edited-${path.basename(target)}`;
          const outCopy = path.join(outputsDir, outName);
          fs.copyFileSync(target, outCopy);
          const stat = fs.statSync(outCopy);
          const afterText = paragraphTexts(docXml).join("\n");
          fileReady = {
            fileId: outName,
            filename: outName,
            sizeBytes: stat.size,
            downloadUrl: `/api/files/download/${encodeURIComponent(outName)}`,
            diffSummary: summary.filter((s) => !s.startsWith("wrote ") && !s.startsWith("backup:")).join("; "),
            beforeText,
            afterText,
            revealPath: target,
          };
        } catch {
          /* card is best-effort — the in-place edit already succeeded */
        }
      }
      return {
        ok: true,
        result: summary.join("\n"),
        preview: {
          kind: "docx-diff",
          path: target,
          backupPath,
          beforeText,
          afterText: paragraphTexts(docXml).join("\n"),
        },
        ...(fileReady ? { fileReady } : {}),
      };
    } catch (e) {
      return { ok: false, error: `Edit failed for ${resolved}: ${e instanceof Error ? e.message : e}` };
    }
  }

  /** Dispatch one parsed tool call — gate + allowlist enforced here. */
  async execute(call: ToolCall): Promise<ToolResult> {
    const gate = this.requireLocalBrain();
    if (gate) return { ok: false, error: gate };
    try {
      switch (call.name) {
        case "search_local_files":
          return this.searchLocalFiles({
            query: String(call.args.query ?? ""),
            directory: call.args.directory ? String(call.args.directory) : undefined,
          });
        case "list_or_count_files":
          return this.listOrCountFiles({
            directory: call.args.directory ? String(call.args.directory) : undefined,
            recursive: typeof call.args.recursive === "boolean" ? call.args.recursive : true,
          });
        case "get_system_ram_and_top_apps":
          return this.getSystemRamAndTopApps({
            limit: typeof call.args.limit === "number" ? call.args.limit : 10,
          });
        case "read_local_file":
          return this.readLocalFile({ path: String(call.args.path ?? "") });
        case "send_file_to_telegram":
          return await this.sendFileToTelegram({
            path: String(call.args.path ?? ""),
            caption: call.args.caption ? String(call.args.caption) : undefined,
          });
        case "read_word_doc":
          return await this.readWordDoc({ path: String(call.args.path ?? "") });
        case "edit_word_doc":
          return await this.editWordDoc({
            path: String(call.args.path ?? ""),
            replacements: call.args.replacements,
            appendParagraphs: Array.isArray(call.args.appendParagraphs)
              ? (call.args.appendParagraphs as unknown[]).map(String)
              : [],
            saveAsNewFile:
              typeof call.args.saveAsNewFile === "string" || typeof call.args.saveAsNewFile === "boolean"
                ? call.args.saveAsNewFile
                : undefined,
          });
        default:
          return { ok: false, error: `Unknown tool: ${call.name}` };
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Prompt suffix describing the marker contract when tools are active. */
  describeForPrompt(): string {
    return (
      `\n\nYou have LOCAL FILE TOOLS (only inside these approved folders: ${this.allowedDirs().join(", ")}). ` +
      "To use one, emit a marker on its own line and STOP — results come back on the next turn:\n" +
      '<<tool:list_or_count_files {"directory":"~/Downloads"}>> — omit "directory" to count across ALL approved folders\n' +
      '<<tool:search_local_files {"query":"resume", "directory":"~/Desktop"}>>\n' +
      '<<tool:read_local_file {"path":"~/Desktop/notes.md"}>> — also reads .docx files\n' +
      '<<tool:send_file_to_telegram {"path":"~/Desktop/resume.pdf", "caption":"Here you go"}>>\n' +
      '<<tool:get_system_ram_and_top_apps {"limit":10}>> — real RAM usage + top memory-consuming apps\n' +
      '<<tool:read_word_doc {"path":"~/Documents/report.docx"}>>\n' +
      '<<tool:edit_word_doc {"path":"~/Documents/report.docx", "replacements":[{"find":"Draft","replace":"Final"}], "appendParagraphs":["Added by localcrew"], "saveAsNewFile":"report-v2.docx"}>>\n' +
      "Never claim you read or sent a file unless a tool result confirms it."
    );
  }
}

// Two accepted marker formats: our explicit <<tool:name {json}>> contract AND
// Gemma 4's native <|tool_call>call:name {json}<tool_call|> syntax — 4B/8B
// models fall back to native syntax despite the prompt contract. `::tool:`
// catches the stripped-`<<` variant small models occasionally emit.
const MARKER_HEAD_RE = /(?:<<|::)tool:(\w+)|<\|tool_call>call:(?:tool:)?(\w+)/g;
// `"?>>` also swallows the `}">>` variant small models emit after the JSON.
const MARKER_END_RE = /^\s*(?:"?>>|<tool_call\|>|<\|tool_call\|>|<\/\|tool_call>)/;

/** Slice a brace-balanced JSON object starting at text[start]=="{". */
function balancedJson(text: string, start: number): string | undefined {
  if (text[start] !== "{") return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === '"') inStr = !inStr;
    if (inStr) continue;
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/** JSON.parse, tolerating Gemma's bare `key:value` argument style. */
function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    // Quote bare keys — {attachmentId: "x"} → {"attachmentId": "x"}.
    const fixed = raw.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
    try {
      const v = JSON.parse(fixed);
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return undefined;
    }
  }
}

/** Every marker span (head + balanced args + terminator) in `text`. */
function markerSpans(text: string): Array<{ start: number; end: number; name: string; json?: string }> {
  const spans: Array<{ start: number; end: number; name: string; json?: string }> = [];
  for (const m of text.matchAll(MARKER_HEAD_RE)) {
    const name = m[1] ?? m[2];
    const brace = text.indexOf("{", m.index + m[0].length);
    if (brace === -1) continue;
    // Small models emit both `<<tool:name {json}>>` and `<<tool:name:{json}>>`.
    if (!/^\s*:?\s*$/.test(text.slice(m.index + m[0].length, brace))) continue;
    const json = balancedJson(text, brace);
    if (!json) continue;
    let end = brace + json.length;
    const term = MARKER_END_RE.exec(text.slice(end));
    if (term) end += term[0].length;
    spans.push({ start: m.index, end, name, json });
  }
  return spans;
}

/** Extract tool markers from assistant output (both marker formats). */
export function parseToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const s of markerSpans(text)) {
    const args = s.json ? parseArgs(s.json) : undefined;
    if (args) calls.push({ name: s.name, args });
  }
  return calls;
}

/** Remove tool markers + Gemma-4 control tokens from user-visible text. */
export function stripToolMarkers(text: string): string {
  const spans = markerSpans(text);
  let out = "";
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start);
    pos = s.end;
  }
  out += text.slice(pos);
  return out
    .replace(/<\|channel>[\s\S]*?<channel\|>/g, "") // <|channel>thought…<channel|> thinking blocks
    .replace(/<\|tool_call>[\s\S]*?(?:<tool_call\|>|$)/g, "") // unparsed/malformed tool calls
    .replace(/<tool_call\|>|<\|tool_call\|>|<\/\|tool_call>/g, "")
    .replace(/<\|?(?:turn|channel|think|message|start|end)\|?>/g, "") // stray control tokens
    .trim();
}
