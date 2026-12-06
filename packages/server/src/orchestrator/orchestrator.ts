import crypto from "node:crypto";
import path from "node:path";
import type { GbnfJsonSchema } from "node-llama-cpp";
import { parseToolCalls, stripToolMarkers, type LocalMacTools, type ToolCall, type ToolResult } from "../connectors/localMac.js";
import { cleanSearchQuery, extractUrls } from "../connectors/webBrowser.js";
import type { ChatMessage } from "../engine.js";
import type { LLMProvider } from "../providers/types.js";
import {
  AGENT_BASE,
  AGENT_SYSTEM,
  BUILDER_PLAN_PROMPT,
  QA_BASE,
  QA_SYSTEM,
  SUBAGENT_ORDER,
  SUBAGENT_PROMPTS,
  type ChatAgent,
  type Mode,
  type SubAgent,
} from "./prompts.js";

/** One live action row in the Thinking & Actions drawer (tool call, scan,
 * sub-agent step, approval wait). */
export interface ActionStep {
  stepId: string;
  title: string;
  detail?: string;
  toolName?: string;
  state: "running" | "done" | "error";
  durationMs?: number;
}

export type CrewEvent =
  | { type: "run:started"; runId: string; sessionId: string; taskId?: number; mode: Mode }
  | { type: "run:status"; runId: string; label: string; tool?: string }
  | { type: "status"; runId: string; agent?: ChatAgent; step: ActionStep }
  | { type: "thinking"; runId: string; agent?: ChatAgent; delta: string }
  | { type: "agent:status"; runId: string; agent: ChatAgent; status: "thinking" | "writing" | "done" }
  | { type: "agent:token"; runId: string; agent: ChatAgent; text: string }
  | { type: "subagent_assigned"; runId: string; subagent: SubAgent; title: string }
  | { type: "subagent_chunk"; runId: string; subagent: SubAgent; text: string }
  | { type: "subagent_done"; runId: string; subagent: SubAgent }
  | {
      type: "approval_required";
      runId: string;
      approval: { id: string; tool: string; summary: string; detail: Record<string, unknown> };
    }
  | { type: "approval_resolved"; runId: string; approvalId: string; approved: boolean }
  | {
      type: "preview";
      runId: string;
      preview: { kind: string; path?: string; backupPath?: string; beforeText?: string; afterText?: string; title?: string; content?: string };
    }
  | {
      type: "file_ready";
      runId: string;
      file: {
        fileId: string;
        filename: string;
        sizeBytes: number;
        downloadUrl: string;
        diffSummary?: string;
        beforeText?: string;
        afterText?: string;
        revealPath?: string;
      };
    }
  | { type: "run:done"; runId: string; sessionId: string; outcome: "completed" | "clarify" | "error"; noteFile?: string; error?: string };

export interface Subtask {
  subagent: SubAgent;
  title: string;
  detail?: string;
}

export interface PlanOutput {
  intent?: "chat" | "build";
  needsClarification: boolean;
  question?: string;
  title: string;
  tags: string[];
  subtasks: Subtask[];
}

export interface SubagentArtifact {
  name: SubAgent;
  title: string;
  output: string;
  ts: string;
}

export interface RunResult {
  outcome: "completed" | "clarify" | "error";
  title: string;
  tags: string[];
  /** True when the run was just conversation — no task/note should be saved. */
  conversational?: boolean;
  /** Sub-agent artifacts produced in builder mode. */
  artifacts: SubagentArtifact[];
  brief?: string;
  deliverable?: string;
  final?: string;
  error?: string;
}

export interface RunChatOptions {
  runId?: string;
  sessionId: string;
  taskId?: number;
  prompt: string;
  mode: Mode;
  /** Earlier user/assistant messages from the same session (already trimmed/compacted). */
  history: ChatMessage[];
  /** Rolling summary of compacted older turns — merged into every system prompt. */
  contextNote?: string;
  /** Tool surface for this turn — Local Mac (local brain only) and/or Web
   * Browser (any brain). Anything with execute() + describeForPrompt(). */
  tools?: {
    execute(call: ToolCall): Promise<ToolResult>;
    describeForPrompt(): string;
    /** Approved dirs for the file prefetch (LocalMacTools only). */
    allowedDirs?(): string[];
  };
  /** Web URL pre-scraper — present when the Web Browser connector is on. */
  web?: {
    scrape(url: string): Promise<ToolResult>;
    search?(query: string): Promise<ToolResult>;
    quote?(symbol: string): Promise<ToolResult>;
  };
  /** Documents the user attached to this chat turn (from /api/chat/upload). */
  attachments?: Array<{ id: string; filename: string; sizeBytes: number; pageCount?: number }>;
  provider: LLMProvider;
  /** Aborts every model turn immediately (Stop button / client disconnect). */
  signal?: AbortSignal;
  emit: (evt: CrewEvent) => void;
  /** Persist a finished main-chat message (session file + DB + global bus). */
  recordMessage: (agent: ChatAgent, content: string) => void;
  /** Persist a finished sub-agent artifact (builder mode). */
  recordArtifact?: (a: SubagentArtifact) => void;
}

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["chat", "build"] },
    needsClarification: { type: "boolean" },
    question: { type: "string" },
    title: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    subtasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          subagent: { type: "string", enum: SUBAGENT_ORDER },
          title: { type: "string" },
          detail: { type: "string" },
        },
        required: ["subagent", "title"],
      },
    },
  },
  required: ["needsClarification", "title", "subtasks"],
} as unknown as GbnfJsonSchema;

const MAX_TOKENS = { plan: 512, sub: 2048, qa: 1024 };

const GREETING_WORDS = "hi+|hello|hey+|yo|sup|hiya|howdy|hola|good\\s+(morning|afternoon|evening|day)";
const GREETING_RE =
  /^(hi+|hello|hey+|yo|sup|hiya|howdy|hola|good\s+(morning|afternoon|evening|day)|thanks|thank\s*you|thx|ok|okay|cool|nice|lol|bye|goodbye)[\s!?.…~]*$/i;
const LEADING_FILLER_RE = new RegExp(
  `^(?:${GREETING_WORDS}|thanks|thank\\s*you|ok|okay|so|well|um|uh|please|btw)[\\s,!.…~:-]+`,
  "i",
);
const CAPABILITY_RE =
  /^(can|could|do|does|are|is|will|would)\s+(you|u|it|this|localcrew|the\s+(app|tool|model|crew|agents?))\b/i;
const META_Q_RE = /^(what|who|how)\s+(can|could|do|does|are)\s+(you|u|the\s+app|localcrew|this)\b/i;
const BUILD_VERB_RE = /\b(build|create|write|draft|make|generate|design|plan|code|implement|develop|compose|produce|summari[sz]e|analyze|outline)\b/i;

/**
 * Lightweight intent check: greetings, casual chat, capability/yes-no and
 * "what can you do" questions should get a direct conversational answer in
 * every mode — never the 3-sub-agent pipeline or a workspace note.
 * Leading greetings/fillers are stripped first so "hi can you edit pdf?"
 * still matches the capability pattern.
 */
export function isConversational(prompt: string): boolean {
  const p = prompt.trim().replace(/\s+/g, " ");
  if (GREETING_RE.test(p)) return true;
  // Strip one or more leading filler/greeting chunks: "hi, ok can you…" → "can you…"
  let q = p;
  for (;;) {
    const s = q.replace(LEADING_FILLER_RE, "").trim();
    if (s === q) break;
    q = s;
  }
  if (!q) return true; // nothing but fillers
  if ((CAPABILITY_RE.test(q) || META_Q_RE.test(q)) && !BUILD_VERB_RE.test(q)) return true;
  // Very short non-imperative questions ("what's up?").
  if (q.length <= 30 && q.split(" ").length <= 4 && !BUILD_VERB_RE.test(q) && /[?]/.test(q)) return true;
  return false;
}

const FILE_Q_RE =
  /(file|folder|director|desktop|document|download|workspace|disk|drive|resume|\.docx|\.pdf|\.txt|\.md|local\s+(mac|files?|folders?|computer|machine|fs|file\s?system)|my\s+computer|my\s+mac|file\s?system)/i;
const FILE_ACTION_RE =
  /(access|see|look|list|count|how many|find|locate|search|read|open|show|fetch|get|what'?s in|inside|check)/i;

/**
 * Pre-turn router for small local models: detects "my files/folders" questions
 * so real fs results can be prefetched and injected — even if a 4B model never
 * learns to emit <<tool:…>> markers on its own.
 */
export function isLocalFileQuery(prompt: string): boolean {
  const p = prompt.trim();
  if (!p) return false;
  if (/\bmy\s+(local|files?|folders?|mac|computer|desktop|documents?|downloads?|workspace|drive|disk)\b/i.test(p))
    return true;
  return FILE_Q_RE.test(p) && FILE_ACTION_RE.test(p);
}

/**
 * Time-sensitive questions (live prices/news/weather) — these get REAL search
 * results injected before the turn via WebBrowserTools.webSearch, so the model
 * answers from data instead of hallucinating stale figures.
 */
const LIVE_Q_RE =
  /\b(today'?s?|tonight|right now|currently?|latest|recent|this (?:week|month|year)|stock (?:market )?price|share price|price of|news|headlines?|weather|forecast|score|earnings|exchange rate|crypto|bitcoin|who won|breaking)\b/i;

export function isLiveInfoQuery(prompt: string): boolean {
  return LIVE_Q_RE.test(prompt.trim());
}

/**
 * Extract a stock ticker from price/stock phrasing — "stock price of NVDA",
 * "NVDA stock", "$TSLA". Requires stock context so "the API price" can't fire.
 */
export function extractTicker(prompt: string): string | undefined {
  const t = prompt.trim();
  const m =
    t.match(/\$([A-Za-z][A-Za-z0-9.\-]{0,9})\b/) ??
    // "stock (price) of/for/on NVDA" — preposition required so "stock price today" can't eat "today"
    t.match(/\b(?:stock|share)s?\s*(?:price|quote|value)?\s+(?:of|for|on|in)\s+([A-Za-z][A-Za-z0-9.\-]{0,9})\b/i) ??
    // "price of AAPL"
    t.match(/\b(?:price|quote|value)\s+(?:of|for|on)\s+([A-Za-z][A-Za-z0-9.\-]{0,9})\b/i) ??
    // "NVDA stock" — uppercase-only here (no /i) so real words can't qualify
    t.match(/\b([A-Z][A-Z0-9.\-]{0,9})\s+(?:stock|share)s?\b/);
  const sym = m?.[1]?.toUpperCase();
  return sym && sym.length >= 1 && sym.length <= 10 ? sym : undefined;
}

const SYSTEM_Q_RE =
  /\b(ram|memory|mem\b|cpu|gpu|system\s+(stats|usage|load|info)|top\s+(apps?|process(es)?)|which\s+apps?|apps?\s+(using|eating|consuming)|how much (ram|memory)|free (ram|memory)|memory usage|resource)/i;

/**
 * System-stats questions ("check my ram", "what apps use a lot of memory") —
 * prefetched via get_system_ram_and_top_apps so the model answers with real
 * numbers without ever emitting a marker.
 */
export function isSystemQuery(prompt: string): boolean {
  return SYSTEM_Q_RE.test(prompt.trim());
}

/** Match a user-mentioned folder name to one of the approved dirs. */
function mentionedDir(prompt: string, allowedDirs: string[]): string | undefined {
  return allowedDirs.find((d) => {
    const base = path.basename(d).toLowerCase();
    return base && new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(prompt);
  });
}

/** Words that are never useful file-search terms. */
const SEARCH_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "have", "has", "are", "was", "were",
  "will", "would", "can", "could", "should", "about", "into", "over", "after", "before",
  "between", "your", "you", "our", "out", "all", "any", "some", "not", "but", "its", "his",
  "her", "their", "them", "they", "she", "him", "who", "what", "when", "where", "which",
  "how", "why", "there", "here", "then", "than", "too", "very", "just", "also", "only",
  "file", "files", "folder", "folders", "directory", "directories", "document", "documents",
  "everything", "anything", "something", "nothing", "it", "me", "my", "mine", "please",
]);

/** "find my resume" / "where's report.pdf" → "resume" / "report.pdf". */
export function extractSearchTerm(prompt: string): string | undefined {
  const m = prompt.match(
    /(?:find|locate|search\s+for|look\s+for|where'?s|where\s+is|fetch|get\s+me)\s+(?:my|the|a|an|me|that)?\s*([\w.\-]{2,40})/i,
  );
  const term = m?.[1];
  if (!term) return undefined;
  const lower = term.toLowerCase();
  // Reject stopwords, pure noise, and tiny fragments ("nd", "the") — but keep
  // short real names that carry a digit or extension ("q3", "v2", "a.md").
  if (SEARCH_STOPWORDS.has(lower)) return undefined;
  if (term.length < 3 && !/[\d.]/.test(term)) return undefined;
  if (!/[a-z]/i.test(term)) return undefined;
  return term;
}

/** Extract and parse the first JSON object in model output. */
function parsePlan(text: string): PlanOutput | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Partial<PlanOutput>;
    const subs = Array.isArray(raw.subtasks)
      ? raw.subtasks
          .filter((s): s is Subtask => typeof s === "object" && s !== null && typeof (s as Subtask).title === "string")
          .map((s) => ({
            ...s,
            subagent: SUBAGENT_ORDER.includes(s.subagent) ? s.subagent : ("executor" as const),
          }))
      : [];
    return {
      intent: raw.intent === "chat" || raw.intent === "build" ? raw.intent : undefined,
      needsClarification: Boolean(raw.needsClarification),
      question: typeof raw.question === "string" ? raw.question : undefined,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Untitled task",
      tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 4) : [],
      subtasks: subs,
    };
  } catch {
    return null;
  }
}

function fallbackPlan(prompt: string): PlanOutput {
  return {
    needsClarification: false,
    title: prompt.split(/\s+/).slice(0, 8).join(" ").slice(0, 60) || "Untitled task",
    tags: ["crew-run"],
    subtasks: [
      { subagent: "architect", title: "Structure the approach", detail: prompt },
      { subagent: "executor", title: "Draft the deliverable", detail: prompt },
      { subagent: "reviewer", title: "Verify and polish", detail: "Check quality against the goal" },
    ],
  };
}

/**
 * Mode-aware runner:
 *  - "qa":      one fast conversational turn, no sub-agents, no note.
 *  - "agent":   one structured agent turn (clarify-if-needed + direct answer).
 *  - "builder": Builder lead plans, then Architect → Executor → Reviewer
 *               sub-agents stream into the right split-pane; the Reviewer's
 *               polished output is posted as the final deliverable.
 */
export async function runChat(opts: RunChatOptions): Promise<RunResult> {
  const runId = opts.runId ?? crypto.randomUUID();
  const { provider, recordMessage, sessionId, mode } = opts;
  const artifacts: SubagentArtifact[] = [];

  // Run-scoped tool tracker — used to warn when attachments went unread.
  const runToolsUsed = new Set<string>();
  const rawEmit = opts.emit;
  let doneWarned = false;
  const emit = (evt: Parameters<typeof rawEmit>[0]) => {
    if (evt.type === "run:done" && !doneWarned) {
      doneWarned = true;
      const attCount = opts.attachments?.length ?? 0;
      const attTools = ["read_attached_document", "edit_attached_document"];
      if (attCount > 0 && !attTools.some((t) => runToolsUsed.has(t))) {
        rawEmit({
          type: "run:status",
          runId,
          label: `Note: ${attCount} attachment${attCount === 1 ? "" : "s"} were provided but never read — the answer may not reflect them.`,
        });
      }
    }
    rawEmit(evt);
  };

  const result: RunResult = { outcome: "error", title: "Untitled task", tags: [], artifacts };

  emit({ type: "run:started", runId, sessionId, taskId: opts.taskId, mode });

  if (!provider.isReady()) {
    result.error = provider.readyHint() ?? "Provider not ready";
    recordMessage("system", `Cannot run: ${result.error}`);
    emit({ type: "run:done", runId, sessionId, outcome: "error", error: result.error });
    return result;
  }

  // ---- Local Mac prefetch router ------------------------------------------
  // File/folder questions get REAL fs results injected into the prompt — the
  // model answers from data even if it never emits a <<tool:…>> marker.
  let promptText = opts.prompt;
  const toolNames = opts.tools ? "tools enabled" : "direct answer";
  emit({ type: "thinking", runId, agent: "assistant", delta: `Routing: ${mode} mode · ${toolNames} · brain ${provider.modelName}\n` });

  // ---- Attached documents -------------------------------------------------
  // Pin the attachment list inside the user turn so the model knows exactly
  // which ids to pass read_attached_document / edit_attached_document.
  if (opts.attachments?.length) {
    const list = opts.attachments
      .map((a) => `- "${a.filename}" (id: ${a.id}${a.pageCount ? `, ${a.pageCount} pages` : ""}, ${a.sizeBytes} bytes)`)
      .join("\n");
    promptText +=
      "\n\n[Documents attached to this chat:\n" + list +
      "\nUse read_attached_document to read them and edit_attached_document to produce an edited copy — " +
      "the edit tool creates a downloadable file card for the user.]";
  }

  // ---- Web URL prefetch router --------------------------------------------
  // URLs in the prompt get scraped in Node BEFORE the turn — the model gets
  // real page markdown even if it never emits a <<tool:…>> marker.
  if (opts.web) {
    const urls = extractUrls(opts.prompt);
    if (urls.length > 0) {
      const pages: string[] = [
        "[Web Browser Connector is ACTIVE — real scraped page content is below. " +
          "Answer from this data directly — never say you cannot browse the internet.]",
      ];
      for (const url of urls) {
        emit({ type: "run:status", runId, label: `Fetching & parsing ${(() => { try { return new URL(url).hostname; } catch { return url; } })()}…` });
        const r = await opts.web.scrape(url);
        if (r.ok) {
          try {
            const p = JSON.parse(r.result!) as { url: string; title: string; markdownContent: string };
            pages.push(`<webpage url="${p.url}" title="${p.title.replace(/"/g, "'")}">\n${p.markdownContent}\n</webpage>`);
          } catch {
            pages.push(`<webpage url="${url}">\n${r.result}\n</webpage>`);
          }
        } else {
          pages.push(`<webpage url="${url}">(scrape failed: ${r.error})</webpage>`);
        }
      }
      emit({ type: "run:status", runId, label: `Used Web Browser: scraped ${urls.length} page${urls.length > 1 ? "s" : ""}` });
      promptText = `${promptText}\n\n${pages.join("\n\n")}`;
    }

    // ---- Live-info prefetch router ------------------------------------------
    // Time-sensitive questions ("today", "current", "stock price", "news",
    // "weather"…) get REAL search results injected — the single biggest
    // hallucination fix for small local models.
    if (opts.web.search && isLiveInfoQuery(opts.prompt)) {
      emit({ type: "run:status", runId, label: "Searching the web…" });
      const query = cleanSearchQuery(opts.prompt);
      const r = await opts.web.search(query);
      const block = r.ok
        ? `<search-results query="${query.replace(/"/g, "'")}">\n${r.result}\n</search-results>`
        : `(web search failed: ${r.error})`;
      promptText =
        `${promptText}\n\n[Web Browser Connector is ACTIVE — real live search results are below. ` +
        `STRICT RULE: quote ONLY the exact figures, dates and headlines that literally appear in these ` +
        `snippets — never output a price, date or fact that is not written here. If the snippets lack ` +
        `the exact number asked for, say so and summarize what they do show. Cite the source URLs.]\n${block}`;
      emit({ type: "run:status", runId, label: "Used Web Browser: searched the web" });
    }

    // ---- Live stock quote -----------------------------------------------------
    // Ticker-shaped stock questions get an exact Yahoo Finance quote injected
    // — search snippets often lack the literal number.
    const ticker = opts.web.quote && /stock|share|\$|price/i.test(opts.prompt) ? extractTicker(opts.prompt) : undefined;
    if (ticker) {
      emit({ type: "run:status", runId, label: `Fetching live quote for ${ticker}…` });
      const q = await opts.web.quote!(ticker);
      if (q.ok) {
        promptText +=
          `\n\n<stock-quote symbol="${ticker}">\n${q.result}\n</stock-quote>\n` +
          `[This JSON is the REAL live quote — state its "price" and "currency" exactly as written, ` +
          `mention the change vs "previousClose", and cite the source.]`;
        emit({ type: "run:status", runId, label: `Used Web Browser: live ${ticker} quote` });
      } else {
        emit({ type: "run:status", runId, label: `Quote lookup failed: ${q.error}` });
      }
    }
  } else if (isLiveInfoQuery(opts.prompt)) {
    // Web OFF + live question: pin the honesty guardrail inside the user turn
    // itself — a tail-of-system-prompt rule alone is too weak for 4B models.
    promptText +=
      "\n\n[Live web access is currently OFF — the Web Browser connector is disabled. " +
      "You do NOT know today's actual figure. Say plainly that you can't fetch live data, " +
      "tell the user to enable Web Browser in Connectors, and do NOT invent a price, " +
      "date or number — not even approximately.]";
  }

  // System-stats questions are checked BEFORE file queries — "check my mac's
  // ram" contains "my mac" and would otherwise trigger a folder scan instead.
  if (opts.tools?.allowedDirs && isSystemQuery(opts.prompt)) {
    emit({ type: "run:status", runId, label: "Reading system memory & top apps…" });
    const stats = await opts.tools.execute({ name: "get_system_ram_and_top_apps", args: { limit: 10 } });
    promptText =
      `${opts.prompt}\n\n[Local Mac Connector is ACTIVE — real system stats below. ` +
      `Answer with this actual RAM breakdown and top-apps list — never say you lack access to system info.]\n` +
      `${stats.ok ? stats.result : `(stats failed: ${stats.error})`}`;
    emit({ type: "run:status", runId, label: "Used Local Mac: read system stats" });
  } else if (opts.tools?.allowedDirs && isLocalFileQuery(opts.prompt)) {
    const allowed = opts.tools.allowedDirs();
    const lines = [
      "[Local Mac Connector is ACTIVE — real filesystem results are below. " +
        "Answer from this data directly — never say you lack file access.]",
      `Approved folders: ${allowed.join(", ")}`,
    ];
    const dir = mentionedDir(opts.prompt, allowed);
    emit({ type: "run:status", runId, label: dir ? `Scanning ${path.basename(dir)}…` : "Scanning approved folders…" });
    const snap = await opts.tools.execute({
      name: "list_or_count_files",
      args: dir ? { directory: dir } : {},
    });
    lines.push(snap.ok ? snap.result! : `(listing failed: ${snap.error})`);

    const term = extractSearchTerm(opts.prompt);
    if (term) {
      emit({ type: "run:status", runId, label: `Searching for "${term}"…` });
      const hits = await opts.tools.execute({ name: "search_local_files", args: { query: term } });
      lines.push(`\nSearch "${term}":\n${hits.ok ? hits.result : `ERROR: ${hits.error}`}`);
    }
    emit({ type: "run:status", runId, label: "Used Local Mac: scanned approved folders" });
    promptText = `${opts.prompt}\n\n${lines.join("\n")}`;
  }

  /**
   * Every system prompt gets the real date + the live-data honesty rule
   * (web on ⇒ use tools/injected data; web off ⇒ admit it's disabled, never
   * fabricate figures), plus the rolling-summary context note.
   */
  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const liveRule = opts.web
    ? "Never guess or fabricate current stock prices, live news, weather or today's events from memory — " +
      "use the web_search/scrape_webpage tools or the injected live data first."
    : "Never guess or fabricate current stock prices, live news, weather or today's events from memory. " +
      "If the user asks for live data, say live web access is currently disabled and they can turn on the " +
      "Web Browser connector in Connectors — do not invent figures, prices or dates.";
  const sys = (p: string) => `${p}\n\nCurrent date: ${today}.\n${liveRule}${opts.contextNote ? `\n\n${opts.contextNote}` : ""}`;

  // Marker prefixes — ours plus Gemma 4's native control tokens. The tail is
  // withheld by the longest prefix so neither can leak split across chunks.
  const MARKS = ["<<tool:", "::tool:", "<|tool_call", "<tool_call|", "<|channel", "<channel|", "<|turn", "<turn|", "<|think", "<think|"];
  const MARK_LEN = Math.max(...MARKS.map((m) => m.length));
  const firstMark = (s: string, from: number) => {
    let idx = -1;
    for (const m of MARKS) {
      const i = s.indexOf(m, from);
      if (i !== -1 && (idx === -1 || i < idx)) idx = i;
    }
    return idx;
  };
  /** Flush the withheld tail minus any truncated marker prefix + channels. */
  const cleanTail = (s: string) => {
    let tail = stripToolMarkers(s);
    const cut = firstMark(tail, 0);
    if (cut !== -1) tail = tail.slice(0, cut);
    return tail;
  };

  // ---- Thinking stream -------------------------------------------------------
  // Think-block sources: `<think>…</think>` (cloud models that inline
  // reasoning), `<|channel>thought…<channel|>` and `<|think>…<think|>` (Gemma 4
  // native control blocks). Content streams live into the Thinking drawer.
  const THINK_STARTS = ["<|channel>thought", "<|think>", "<think>"];
  const THINK_ENDS = ["<channel|>", "<think|>", "</think>"];
  const THINK_END_LEN = Math.max(...THINK_ENDS.map((e) => e.length));
  /** Incremental think-block extractor over a growing `raw` buffer. */
  const makeThinkScanner = (agent: ChatAgent) => {
    let scanPos = 0;
    let inner: number | null = null; // content start of the open think block
    let flushedThink = 0;
    return (raw: string) => {
      for (;;) {
        if (inner === null) {
          let best = -1;
          let mLen = 0;
          for (const m of THINK_STARTS) {
            const i = raw.indexOf(m, scanPos);
            if (i !== -1 && (best === -1 || i < best)) {
              best = i;
              mLen = m.length;
            }
          }
          if (best === -1) return;
          inner = best + mLen;
          flushedThink = inner;
          scanPos = inner;
        } else {
          let eIdx = -1;
          let eLen = 0;
          for (const e of THINK_ENDS) {
            const i = raw.indexOf(e, inner);
            if (i !== -1 && (eIdx === -1 || i < eIdx)) {
              eIdx = i;
              eLen = e.length;
            }
          }
          // Withhold THINK_END_LEN so a split end marker can't leak a fragment.
          const safeEnd = eIdx === -1 ? Math.max(inner, raw.length - THINK_END_LEN) : eIdx;
          if (safeEnd > flushedThink) {
            emit({ type: "thinking", runId, agent, delta: raw.slice(flushedThink, safeEnd) });
            flushedThink = safeEnd;
          }
          if (eIdx === -1) return;
          inner = null;
          scanPos = eIdx + eLen;
        }
      }
    };
  };
  /** Structured orchestrator reasoning — narrates decisions the model didn't. */
  const think = (agent: ChatAgent, delta: string) => emit({ type: "thinking", runId, agent, delta });

  /** One visible main-chat turn (qa/agent) — streams tokens. */
  const visibleTurn = async (
    agent: Exclude<ChatAgent, "system">,
    systemPrompt: string,
    messages: ChatMessage[],
    maxTokens: number,
  ): Promise<string> => {
    emit({ type: "agent:status", runId, agent, status: "thinking" });
    const thinkScan = makeThinkScanner(agent);
    let acc = "";
    let flushed = 0;
    let streamed = false;
    const text = await provider.generateTurn({
      systemPrompt: sys(systemPrompt),
      messages,
      maxTokens,
      signal: opts.signal,
      onThink: (t) => emit({ type: "thinking", runId, agent, delta: t }),
      onToken: (t) => {
        acc += t;
        thinkScan(acc);
        const markIdx = firstMark(acc, flushed);
        const safeEnd = markIdx === -1 ? Math.max(flushed, acc.length - MARK_LEN) : markIdx;
        if (safeEnd > flushed) {
          if (!streamed) {
            streamed = true;
            emit({ type: "agent:status", runId, agent, status: "writing" });
          }
          emit({ type: "agent:token", runId, agent, text: acc.slice(flushed, safeEnd) });
          flushed = safeEnd;
        }
      },
    });
    const tail = cleanTail(acc.slice(flushed));
    if (tail) emit({ type: "agent:token", runId, agent, text: tail });
    emit({ type: "agent:status", runId, agent, status: "done" });
    const out = stripToolMarkers(acc || text);
    recordMessage(agent, out);
    return out;
  };

  /** Human-facing labels for tool steps (live activity pill). */
  const toolLabel = (call: ToolCall): string => {
    const a = call.args;
    const base = (p: unknown) => path.basename(String(p ?? "").replace(/\/$/, "")) || String(p ?? "");
    switch (call.name) {
      case "list_or_count_files":
        return `Scanning ${a.directory ? base(a.directory) : "approved folders"}…`;
      case "search_local_files":
        return `Searching for "${String(a.query ?? "")}"…`;
      case "semantic_search_files":
        return `Searching local Second Brain for "${String(a.query ?? "").slice(0, 50)}"…`;
      case "read_local_file":
      case "read_word_doc":
        return `Reading ${base(a.path)}…`;
      case "edit_word_doc":
        return `Editing ${base(a.path)}…`;
      case "read_attached_document":
        return `Reading attached ${base(a.filename ?? a.attachmentId)}…`;
      case "edit_attached_document":
        return `Editing attached ${base(a.filename ?? a.attachmentId)}…`;
      case "send_file_to_telegram":
        return `Sending ${base(a.path)} to Telegram…`;
      case "get_system_ram_and_top_apps":
        return "Reading system memory & top apps…";
      case "scrape_webpage":
        return `Fetching & parsing ${(() => { try { return new URL(String(a.url)).hostname; } catch { return "page"; } })()}…`;
      case "scrape_multiple_urls":
        return `Fetching ${Array.isArray(a.urls) ? a.urls.length : "?"} pages…`;
      case "web_search":
        return `Searching the web for "${String(a.query ?? "").slice(0, 50)}"…`;
      case "stock_quote":
        return `Fetching live quote for ${String(a.symbol ?? "").toUpperCase()}…`;
      default:
        return `Running ${call.name}…`;
    }
  };

  /**
   * ReAct tool loop for a connector-enabled turn. Tokens stream live — the
   * last `MARK.length` chars are withheld so a `<<tool:` marker prefix split
   * across chunks can never leak into the chat. Once a marker starts, the
   * rest of that round stays hidden; real tool results are fed back until
   * the model answers cleanly (≤4 rounds).
   */
  const toolTurn = async (
    agent: Exclude<ChatAgent, "system">,
    systemPrompt: string,
    messages: ChatMessage[],
    maxTokens: number,
  ): Promise<string> => {
    emit({ type: "agent:status", runId, agent, status: "thinking" });
    const thinkScan = makeThinkScanner(agent);
    const msgs = [...messages];
    const used: string[] = [];
    let lastText = "";
    let streamedAny = false;
    for (let round = 0; round < 4; round++) {
      let raw = "";
      let flushed = 0; // chars of `raw` already emitted to the user
      let wrote = false;
      const text = await provider.generateTurn({
        systemPrompt: sys(systemPrompt),
        messages: msgs,
        maxTokens,
        signal: opts.signal,
        onThink: (t) => emit({ type: "thinking", runId, agent, delta: t }),
        onToken: (t) => {
          raw += t;
          thinkScan(raw);
          const markIdx = firstMark(raw, flushed);
          // Emit up to the marker (or to len-MARK so a split marker stays held).
          const safeEnd = markIdx === -1 ? Math.max(flushed, raw.length - MARK_LEN) : markIdx;
          if (safeEnd > flushed) {
            if (!wrote) {
              wrote = true;
              emit({ type: "agent:status", runId, agent, status: "writing" });
            }
            const delta = raw.slice(flushed, safeEnd);
            flushed = safeEnd;
            if (delta.trim() !== "" || streamedAny) {
              streamedAny = true;
              emit({ type: "agent:token", runId, agent, text: delta });
            }
          }
        },
      });
      lastText = raw || text;
      if (opts.signal?.aborted) break; // Stop pressed — keep what streamed
      const calls = parseToolCalls(lastText);
      const visible = stripToolMarkers(lastText);
      if (calls.length === 0) {
        // No complete marker this round — flush the withheld tail (control
        // tokens/channel blocks stripped, truncated marker prefixes cut).
        const tail = cleanTail(raw.slice(flushed));
        if (tail) {
          emit({ type: "agent:token", runId, agent, text: tail });
          streamedAny = true;
        }
        if (!streamedAny && visible) emit({ type: "agent:token", runId, agent, text: visible });
        emit({ type: "agent:status", runId, agent, status: "done" });
        if (used.length) emit({ type: "run:status", runId, label: `Used tools: ${[...new Set(used)].join(", ")}` });
        recordMessage(agent, visible);
        return visible;
      }
      msgs.push({ role: "assistant", content: lastText });
      const results: string[] = [];
      for (const call of calls) {
        emit({ type: "run:status", runId, label: toolLabel(call), tool: call.name });
        used.push(call.name);
        runToolsUsed.add(call.name);
        think(agent, `\n→ ${call.name}(${JSON.stringify(call.args).slice(0, 240)})\n`);
        const r = await opts.tools!.execute(call);
        if (!r.ok) console.error(`[tools] ${call.name} failed:`, r.error, "| args:", JSON.stringify(call.args).slice(0, 500));
        think(agent, `← ${call.name}: ${r.ok ? "ok" : `FAILED — ${r.error}`}\n`);
        if (r.preview) emit({ type: "preview", runId, preview: r.preview });
        if (r.fileReady) emit({ type: "file_ready", runId, file: r.fileReady });
        results.push(`<tool_result name="${call.name}">${r.ok ? r.result : `ERROR: ${r.error}`}</tool_result>`);
      }
      msgs.push({ role: "user", content: `Tool results:\n${results.join("\n")}\n\nNow answer the user using this real data — or call another tool.` });
      if (visible) msgs.push({ role: "user", content: `(your visible preface was: "${visible.slice(0, 200)}")` });
    }
    emit({ type: "agent:status", runId, agent, status: "done" });
    if (used.length) emit({ type: "run:status", runId, label: `Used tools: ${[...new Set(used)].join(", ")}` });
    const out = stripToolMarkers(lastText);
    if (out) emit({ type: "agent:token", runId, agent, text: out });
    recordMessage(agent, out);
    return out;
  };

  /** Pick the tool-enabled loop or the plain streaming turn for a visible reply. */
  const answerTurn = (
    agent: Exclude<ChatAgent, "system">,
    basePrompt: string,
    honestPrompt: string,
    messages: ChatMessage[],
    maxTokens: number,
  ) =>
    opts.tools
      ? toolTurn(agent, basePrompt + opts.tools.describeForPrompt(), messages, maxTokens)
      : visibleTurn(agent, honestPrompt, messages, maxTokens);

  /** One sub-agent turn — streams into the right split-pane only. */
  const subTurn = async (
    subagent: SubAgent,
    title: string,
    messages: ChatMessage[],
  ): Promise<string> => {
    const label = SUBAGENT_PROMPTS[subagent].label;
    const thinkScan = makeThinkScanner("builder");
    // Providers occasionally return empty output — retry once before failing.
    for (let attempt = 0; attempt < 2; attempt++) {
      let acc = "";
      const text = await provider.generateTurn({
        systemPrompt: sys(SUBAGENT_PROMPTS[subagent].system),
        messages,
        maxTokens: MAX_TOKENS.sub,
        signal: opts.signal,
        onThink: (t) => emit({ type: "thinking", runId, agent: "builder", delta: t }),
        onToken: (t) => {
          acc += t;
          thinkScan(acc);
          emit({ type: "subagent_chunk", runId, subagent, text: t });
        },
      });
      const out = acc || text;
      if (opts.signal?.aborted) return out; // Stop pressed — keep partial
      if (!out.trim()) {
        if (attempt === 0) emit({ type: "run:status", runId, label: `${label} returned nothing — retrying…` });
        continue;
      }
      emit({ type: "subagent_done", runId, subagent });
      const artifact: SubagentArtifact = { name: subagent, title, output: out, ts: new Date().toISOString() };
      artifacts.push(artifact);
      opts.recordArtifact?.(artifact);
      return out;
    }
    // Never silently mark an empty sub-agent response as Done — surface it.
    throw new Error(`${label} returned an empty response — the model produced no output for its assignment`);
  };

  /** Conversational fallback used when a non-qa mode gets casual chat. */
  const conversationalAnswer = async (): Promise<RunResult> => {
    result.final = await answerTurn(
      "assistant",
      QA_BASE,
      QA_SYSTEM,
      historyTail(10).concat({ role: "user", content: promptText }),
      MAX_TOKENS.qa,
    );
    result.title = opts.prompt.slice(0, 60);
    result.conversational = true;
    result.outcome = "completed";
    emit({ type: "run:done", runId, sessionId, outcome: "completed" });
    return result;
  };

  const historyTail = (n: number) => opts.history.slice(-n);

  try {
    // ---- Q&A -----------------------------------------------------------------
    if (mode === "qa") {
      result.title = opts.prompt.slice(0, 60);
      result.final = await answerTurn("assistant", QA_BASE, QA_SYSTEM, historyTail(10).concat({ role: "user", content: promptText }), MAX_TOKENS.qa);
      result.outcome = "completed";
      emit({ type: "run:done", runId, sessionId, outcome: "completed" });
      return result;
    }

    // ---- Agent -----------------------------------------------------------------
    if (mode === "agent") {
      if (isConversational(opts.prompt)) return conversationalAnswer();
      result.title = opts.prompt.slice(0, 60);
      result.final = await answerTurn("assistant", AGENT_BASE, AGENT_SYSTEM, historyTail(12).concat({ role: "user", content: promptText }), MAX_TOKENS.sub);
      result.deliverable = result.final;
      result.outcome = "completed";
      emit({ type: "run:done", runId, sessionId, outcome: "completed" });
      return result;
    }

    // ---- Builder -----------------------------------------------------------------
    // Intent check: greetings / questions get a direct answer, not the crew.
    if (isConversational(opts.prompt)) return conversationalAnswer();

    emit({ type: "run:status", runId, label: "Builder is breaking down the task…" });
    emit({ type: "agent:status", runId, agent: "builder", status: "thinking" });
    think("builder", "Decomposing the request into sub-agent assignments…\n");

    const planText = await provider.generateTurn({
      systemPrompt: sys(BUILDER_PLAN_PROMPT),
      messages: historyTail(4).concat({ role: "user", content: promptText }),
      jsonSchema: PLAN_SCHEMA,
      maxTokens: MAX_TOKENS.plan,
      signal: opts.signal,
      onThink: (t) => emit({ type: "thinking", runId, agent: "builder", delta: t }),
    });
    emit({ type: "agent:status", runId, agent: "builder", status: "done" });

    const plan = parsePlan(planText) ?? fallbackPlan(opts.prompt);

    // Model-level intent check (backstops the heuristic for non-obvious cases).
    if (plan.intent === "chat" && !plan.needsClarification) return conversationalAnswer();

    result.title = plan.title;
    result.tags = plan.tags.length ? plan.tags : ["crew-run"];

    if (plan.needsClarification && plan.question) {
      recordMessage("builder", plan.question);
      result.outcome = "clarify";
      result.final = plan.question;
      emit({ type: "run:done", runId, sessionId, outcome: "clarify" });
      return result;
    }

    // Assign sub-tasks (fill missing slots from the canonical order).
    const assignments = SUBAGENT_ORDER.map((name, i) => {
      const s = plan.subtasks.find((t) => t.subagent === name) ?? plan.subtasks[i];
      return { subagent: name, title: s?.title ?? SUBAGENT_PROMPTS[name].label, detail: s?.detail };
    });
    emit({ type: "run:status", runId, label: `Builder → assigning ${assignments.length} sub-tasks` });
    for (const a of assignments) {
      emit({ type: "subagent_assigned", runId, subagent: a.subagent, title: a.title });
      think("builder", `→ ${a.subagent}: ${a.title}\n`);
    }

    // Architect → Executor → Reviewer, each seeing upstream output.
    const spec = await subTurn("architect", assignments[0].title, [
      {
        role: "user",
        content: `Goal: ${promptText}\n\nYour assignment: ${assignments[0].title}${assignments[0].detail ? ` — ${assignments[0].detail}` : ""}`,
      },
    ]);
    emit({ type: "run:status", runId, label: "Architect done — Executor drafting…" });

    const draft = await subTurn("executor", assignments[1].title, [
      {
        role: "user",
        content: `Goal: ${promptText}\n\nYour assignment: ${assignments[1].title}${assignments[1].detail ? ` — ${assignments[1].detail}` : ""}\n\nArchitect's spec:\n${spec}`,
      },
    ]);
    emit({ type: "run:status", runId, label: "Executor done — Reviewer polishing…" });

    const polished = await subTurn("reviewer", assignments[2].title, [
      {
        role: "user",
        content: `Goal: ${promptText}\n\nYour assignment: ${assignments[2].title}${assignments[2].detail ? ` — ${assignments[2].detail}` : ""}\n\nArchitect's spec:\n${spec}\n\nExecutor's draft:\n${draft}`,
      },
    ]);

    // Post the polished deliverable to the main chat.
    emit({ type: "run:status", runId, label: "Done — deliverable ready" });
    recordMessage("builder", polished);
    result.brief = spec;
    result.deliverable = polished;
    result.final = polished;
    result.outcome = "completed";
    // Surface the deliverable in the Workbench "Preview & Diff" tab.
    emit({ type: "preview", runId, preview: { kind: "markdown", title: result.title ?? "Deliverable", content: polished } });
    emit({ type: "run:done", runId, sessionId, outcome: "completed" });
    return result;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    recordMessage("system", `Run failed: ${result.error}`);
    emit({ type: "run:done", runId, sessionId, outcome: "error", error: result.error });
    return result;
  }
}
