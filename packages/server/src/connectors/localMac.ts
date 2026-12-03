import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  result?: string;
  error?: string;
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_RESULTS = 40;
const MAX_WALK_ENTRIES = 5000;
const MAX_DEPTH = 5;
const SKIP_DIRS = new Set(["node_modules", ".git", ".Trash", "Library"]);

export function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return path.join(os.homedir(), p.slice(1));
  return p;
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
    },
  ) {}

  /** Resolved, deduplicated allowlist. */
  allowedDirs(): string[] {
    const dirs = this.opts.allowedPaths().map((p) => path.resolve(expandHome(p)));
    return [...new Set(dirs)];
  }

  /** True when `p` resolves inside one of the approved folders. */
  isAllowed(p: string): boolean {
    const resolved = path.resolve(expandHome(p));
    return this.allowedDirs().some((dir) => resolved === dir || resolved.startsWith(dir + path.sep));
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

  readLocalFile({ path: p }: { path: string }): ToolResult {
    const err = this.requireAllowed(p);
    if (err) return { ok: false, error: err };
    const resolved = path.resolve(expandHome(p));
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) return { ok: false, error: `${resolved} is a directory` };
      if (stat.size > MAX_READ_BYTES) {
        return { ok: false, error: `File too large to read inline (${(stat.size / 1024 ** 2).toFixed(1)} MB — cap is 512 KB)` };
      }
      const text = fs.readFileSync(resolved, "utf8");
      return { ok: true, result: `--- ${resolved} (${stat.size} bytes) ---\n${text}` };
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
        case "read_local_file":
          return this.readLocalFile({ path: String(call.args.path ?? "") });
        case "send_file_to_telegram":
          return await this.sendFileToTelegram({
            path: String(call.args.path ?? ""),
            caption: call.args.caption ? String(call.args.caption) : undefined,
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
      '<<tool:search_local_files {"query":"resume", "directory":"~/Desktop"}>>\n' +
      '<<tool:read_local_file {"path":"~/Desktop/notes.md"}>>\n' +
      '<<tool:send_file_to_telegram {"path":"~/Desktop/resume.pdf", "caption":"Here you go"}>>\n' +
      "Never claim you read or sent a file unless a tool result confirms it."
    );
  }
}

const TOOL_RE = /<<tool:(\w+)\s*(\{[\s\S]*?\})\s*>>/g;

/** Extract <<tool:name {json}>> markers from assistant output. */
export function parseToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const m of text.matchAll(TOOL_RE)) {
    try {
      calls.push({ name: m[1], args: JSON.parse(m[2]) as Record<string, unknown> });
    } catch {
      /* malformed marker — ignore */
    }
  }
  return calls;
}

/** Remove tool markers from the user-visible reply text. */
export function stripToolMarkers(text: string): string {
  return text.replace(TOOL_RE, "").trim();
}
