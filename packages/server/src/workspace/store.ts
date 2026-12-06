import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "../paths.js";
import type { FileCard } from "../attachments.js";
import type { ActionStep, SubagentArtifact } from "../orchestrator/orchestrator.js";
import type { ChatAgent, Mode } from "../orchestrator/prompts.js";

export interface SessionMessage {
  /** Unique message id — lets clients update exactly this turn's bubble. */
  id?: string;
  role: "user" | "assistant";
  agent?: ChatAgent;
  content: string;
  ts: string;
  /** Monotonic position in the conversation — user turn N, replies N+1. */
  seq?: number;
  /** Provider/model that produced an assistant turn (audit trail across brain switches). */
  modelUsed?: string;
  /** "note" renders as a saved-note chip instead of a text bubble. */
  kind?: "text" | "note";
  noteFile?: string;
  /** Documents the user attached to this message (paperclip/drag-drop uploads). */
  attachments?: Array<{ id: string; filename: string; sizeBytes?: number; mimeType?: string }>;
  /** Downloadable output files produced for this turn (file_ready cards). */
  files?: FileCard[];
  /** User pressed Stop mid-generation — partial reply. */
  stopped?: boolean;
  /** Classified stop reason for this turn (universal stop watchdog). */
  stopReason?: string;
  /** Boss Alert payload when the stop was abnormal — persists across reloads. */
  bossAlert?: import("../stopWatchdog.js").BossAlert;
  /** Reasoning deltas streamed during this turn (think blocks, cloud
   * reasoning fields, orchestrator narration) — feeds the Thinking drawer. */
  thinkingLog?: string;
  /** Tool/action timeline produced during this turn. */
  actionSteps?: ActionStep[];
}

/** Cached condensation of older turns — covers messages with seq ≤ upToSeq. */
export interface RollingSummary {
  text: string;
  upToSeq: number;
}

export interface ChatSessionMeta {
  id: string;
  title: string;
  provider: string;
  model: string;
  mode?: Mode;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface ChatSession extends ChatSessionMeta {
  messages: SessionMessage[];
  artifacts?: SubagentArtifact[];
  /** Cached rolling summary of compacted older turns. */
  rollingSummary?: RollingSummary;
}

export interface NoteInput {
  title: string;
  sessionId: string;
  agents: string[];
  model: string;
  tags: string[];
  /** Markdown body (without frontmatter). */
  body: string;
}

export interface NoteMeta {
  file: string;
  title: string;
  date: string;
  agents: string[];
  model: string;
  sessionId: string;
  tags: string[];
  excerpt: string;
}

export interface Note extends NoteMeta {
  /** Full file content including frontmatter. */
  content: string;
}

export interface NoteQuery {
  q?: string;
  tag?: string;
  /** YYYY-MM-DD prefix match. */
  date?: string;
}

const INDEX_FILE = "index.json";

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return slug || "note";
}

function fmValue(v: string | string[]): string {
  if (Array.isArray(v)) return `[${v.join(", ")}]`;
  return /^[a-zA-Z0-9 _.\-/:@]+$/.test(v) ? v : JSON.stringify(v);
}

function parseFrontmatter(content: string): Record<string, string | string[]> {
  const meta: Record<string, string | string[]> = {};
  if (!content.startsWith("---\n")) return meta;
  const end = content.indexOf("\n---", 4);
  if (end === -1) return meta;
  for (const line of content.slice(4, end).split("\n")) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (raw.startsWith("[") && raw.endsWith("]")) {
      meta[key] = raw
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    } else {
      meta[key] = raw.replace(/^"|"$/g, "");
    }
  }
  return meta;
}

/** Persists chat sessions and auto-generated agent notes under a local folder. */
export class WorkspaceStore {
  readonly dir: string;
  private chatsDir: string;
  private notesDir: string;
  private indexPath: string;

  constructor(dir?: string) {
    this.dir = dir ?? path.join(HOME_DIR, "workspace");
    this.chatsDir = path.join(this.dir, "chats");
    this.notesDir = path.join(this.dir, "notes");
    this.indexPath = path.join(this.chatsDir, INDEX_FILE);
    fs.mkdirSync(this.chatsDir, { recursive: true });
    fs.mkdirSync(this.notesDir, { recursive: true });
  }

  // ---- chat sessions --------------------------------------------------------

  private readIndex(): ChatSessionMeta[] {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as ChatSessionMeta[];
    } catch {
      return [];
    }
  }

  private writeIndex(sessions: ChatSessionMeta[]): void {
    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    fs.writeFileSync(this.indexPath, JSON.stringify(sessions, null, 2));
  }

  listSessions(): ChatSessionMeta[] {
    return this.readIndex();
  }

  createSession(meta: { title: string; provider: string; model: string; mode?: Mode }): ChatSession {
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: crypto.randomUUID(),
      title: meta.title.slice(0, 80),
      provider: meta.provider,
      model: meta.model,
      mode: meta.mode,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      messages: [],
      artifacts: [],
    };
    this.writeSession(session);
    const index = this.readIndex().filter((s) => s.id !== session.id);
    const { messages: _m, ...metaRow } = session;
    this.writeIndex([metaRow, ...index]);
    return session;
  }

  private writeSession(session: ChatSession): void {
    fs.writeFileSync(
      path.join(this.chatsDir, `${session.id}.json`),
      JSON.stringify(session, null, 2),
    );
  }

  getSession(id: string): ChatSession | undefined {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.chatsDir, `${id}.json`), "utf8")) as ChatSession;
    } catch {
      return undefined;
    }
  }

  deleteSession(id: string): boolean {
    if (!this.getSession(id)) return false;
    fs.rmSync(path.join(this.chatsDir, `${id}.json`), { force: true });
    this.writeIndex(this.readIndex().filter((s) => s.id !== id));
    return true;
  }

  appendMessage(sessionId: string, msg: SessionMessage): ChatSession | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    if (msg.seq === undefined) msg.seq = session.messages.length;
    session.messages.push(msg);
    session.messageCount = session.messages.length;
    session.updatedAt = new Date().toISOString();
    this.writeSession(session);
    const index = this.readIndex().map((s) =>
      s.id === sessionId
        ? { ...s, updatedAt: session.updatedAt, messageCount: session.messageCount, model: session.model, provider: session.provider, mode: session.mode }
        : s,
    );
    this.writeIndex(index);
    return session;
  }

  /** Patch an existing message in place (watchdog annotations, etc.). */
  updateMessage(sessionId: string, messageId: string, patch: Partial<SessionMessage>): void {
    const session = this.getSession(sessionId);
    if (!session) return;
    const i = session.messages.findIndex((m) => m.id === messageId);
    if (i === -1) return;
    session.messages[i] = { ...session.messages[i], ...patch };
    this.writeSession(session);
  }

  /** Update the session's lifecycle mode (latest run wins). */
  setMode(sessionId: string, mode: Mode): void {
    const session = this.getSession(sessionId);
    if (!session) return;
    session.mode = mode;
    this.writeSession(session);
    this.writeIndex(this.readIndex().map((s) => (s.id === sessionId ? { ...s, mode } : s)));
  }

  /** Cache the rolling summary covering messages up to seq `s.upToSeq`. */
  setRollingSummary(sessionId: string, s: RollingSummary): void {
    const session = this.getSession(sessionId);
    if (!session) return;
    session.rollingSummary = s;
    this.writeSession(session);
  }

  /** Persist a finished sub-agent artifact (builder mode). */
  appendArtifact(sessionId: string, artifact: SubagentArtifact): ChatSession | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    (session.artifacts ??= []).push(artifact);
    session.updatedAt = new Date().toISOString();
    this.writeSession(session);
    return session;
  }

  // ---- notes ----------------------------------------------------------------

  saveNote(input: NoteInput): NoteMeta {
    const date = new Date().toISOString().slice(0, 10);
    const base = slugify(input.title);
    let file = `${date}-${base}.md`;
    let n = 2;
    while (fs.existsSync(path.join(this.notesDir, file))) {
      file = `${date}-${base}-${n}.md`;
      n++;
    }

    const frontmatter = [
      "---",
      `title: ${fmValue(input.title)}`,
      `date: ${date}`,
      `agents_involved: ${fmValue(input.agents)}`,
      `model_used: ${fmValue(input.model)}`,
      `session_id: ${fmValue(input.sessionId)}`,
      `tags: ${fmValue(input.tags)}`,
      "---",
      "",
    ].join("\n");

    fs.writeFileSync(path.join(this.notesDir, file), frontmatter + input.body);
    return {
      file,
      title: input.title,
      date,
      agents: input.agents,
      model: input.model,
      sessionId: input.sessionId,
      tags: input.tags,
      excerpt: input.body.replace(/[#*_`>\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140),
    };
  }

  private noteMetaFromFile(file: string): NoteMeta {
    const content = fs.readFileSync(path.join(this.notesDir, file), "utf8");
    const fm = parseFrontmatter(content);
    const str = (k: string) => (typeof fm[k] === "string" ? (fm[k] as string) : "");
    const list = (k: string) => (Array.isArray(fm[k]) ? (fm[k] as string[]) : []);
    const body = content.replace(/^---\n[\s\S]*?\n---\n?/, "");
    return {
      file,
      title: str("title") || file.replace(/\.md$/, ""),
      date: str("date") || file.slice(0, 10),
      agents: list("agents_involved"),
      model: str("model_used"),
      sessionId: str("session_id"),
      tags: list("tags"),
      excerpt: body.replace(/[#*_`>\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140),
    };
  }

  listNotes(query: NoteQuery = {}): NoteMeta[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.notesDir).filter((f) => f.endsWith(".md"));
    } catch {
      return [];
    }
    return files
      .map((f) => ({ meta: this.noteMetaFromFile(f), raw: () => fs.readFileSync(path.join(this.notesDir, f), "utf8") }))
      .map(({ meta, raw }) => ({ meta, raw }))
      .filter(({ meta, raw }) => {
        if (query.date && !meta.date.startsWith(query.date)) return false;
        if (query.tag && !meta.tags.some((t) => t.toLowerCase() === query.tag!.toLowerCase())) return false;
        if (query.q) {
          const hay = `${meta.title} ${meta.tags.join(" ")} ${raw()}`.toLowerCase();
          if (!hay.includes(query.q.toLowerCase())) return false;
        }
        return true;
      })
      .map(({ meta }) => meta)
      .sort((a, b) => b.file.localeCompare(a.file));
  }

  getNote(file: string): Note | undefined {
    // Prevent path traversal — only plain .md file names are allowed.
    if (!/^[\w.\-]+\.md$/.test(file) || file.includes("..")) return undefined;
    const p = path.join(this.notesDir, file);
    if (!fs.existsSync(p)) return undefined;
    const content = fs.readFileSync(p, "utf8");
    return { ...this.noteMetaFromFile(file), content };
  }

  allTags(): string[] {
    const tags = new Set<string>();
    for (const meta of this.listNotes()) meta.tags.forEach((t) => tags.add(t));
    return [...tags].sort();
  }
}
