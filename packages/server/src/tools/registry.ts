import path from "node:path";
import type { AttachmentStore } from "../attachments.js";
import type { LocalMacTools, ToolCall, ToolResult } from "../connectors/localMac.js";
import type { WebBrowserTools } from "../connectors/webBrowser.js";

/** Everything a tool must declare to join the shared registry. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the args object (documentation + MCP parity). */
  parametersSchema: Record<string, unknown>;
  /** True ⇒ stripped from prompts and refused at call time on cloud brains. */
  requiresLocalBrain: boolean;
  /** True ⇒ pauses for a human Approve card unless auto-approve is on. */
  requiresApproval: boolean;
  /** Live connector gate — e.g. Local Mac enabled, Web Browser enabled,
   *  or "session has attachments" for document tools. */
  enabled?: (ctx: Pick<RegistryContext, "localBrain" | "sessionId">) => boolean;
  /** One-line summary for approval cards and status pills. */
  describeCall(args: Record<string, unknown>): string;
  run(call: ToolCall, ctx?: RegistryContext): Promise<ToolResult>;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  /** One-line human summary ("Edit ~/Documents/report.docx — 2 replacements"). */
  summary: string;
  /** Structured detail for the card (path, backupPath, recipient, diff…). */
  detail: Record<string, unknown>;
}

/** Per-turn execution context. */
export interface RegistryContext {
  /** True while a local GGUF is the active brain. */
  localBrain: boolean;
  /** Active chat session — gates session-scoped tools (attached documents). */
  sessionId?: string;
  /** Ask a human before running an approval-gated call → resolves approved? */
  requestApproval?: (req: ApprovalRequest) => Promise<boolean>;
  /** Config flag: skip approvals for local edits ("Auto-approve local edits"). */
  autoApprove?: boolean;
}

const base = (p: unknown) => {
  const s = String(p ?? "").replace(/\/+$/, "");
  return s ? (path.basename(s) || s) : "?";
};

/**
 * Central, strongly-typed tool registry shared across Q&A, Agent and Builder.
 * Built-in sources (Local Mac, Web Browser) register their specs at startup;
 * MCP servers register dynamically as they connect.
 */
export class ToolRegistry {
  private specs = new Map<string, ToolSpec>();

  register(spec: ToolSpec): void {
    this.specs.set(spec.name, spec);
  }

  unregister(name: string): void {
    this.specs.delete(name);
  }

  /** Drop every spec whose name starts with `prefix` (e.g. a removed MCP server). */
  unregisterByPrefix(prefix: string): number {
    let n = 0;
    for (const name of this.specs.keys()) {
      if (name.startsWith(prefix)) {
        this.specs.delete(name);
        n++;
      }
    }
    return n;
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  countByPrefix(prefix: string): number {
    let n = 0;
    for (const name of this.specs.keys()) if (name.startsWith(prefix)) n++;
    return n;
  }

  /** Tools usable under `ctx` — cloud brains never even see local-brain tools. */
  available(ctx: Pick<RegistryContext, "localBrain" | "sessionId">): ToolSpec[] {
    return [...this.specs.values()].filter(
      (s) => !(s.requiresLocalBrain && !ctx.localBrain) && (s.enabled?.(ctx) ?? true),
    );
  }

  /** Prompt suffix describing available tools + the marker contract. */
  describeForPrompt(ctx: Pick<RegistryContext, "localBrain" | "sessionId">): string {
    const tools = this.available(ctx);
    if (tools.length === 0) return "";
    const lines = tools.map((t) => `<<tool:${t.name} ${JSON.stringify(exampleArgs(t))}>> — ${t.description}`);
    return (
      "\n\nYou have TOOLS. To use one, emit a marker on its own line and STOP — results come back on the next turn:\n" +
      lines.join("\n") +
      "\nNever claim you completed an action unless a tool result confirms it."
    );
  }

  /**
   * Gate + approval + dispatch. Errors come back as {ok:false,error} — never
   * thrown — so the tool loop can feed them to the model as plain text.
   */
  async execute(call: ToolCall, ctx: RegistryContext): Promise<ToolResult> {
    const spec = this.specs.get(call.name);
    if (!spec) return { ok: false, error: `Unknown tool: ${call.name}` };
    if (spec.requiresLocalBrain && !ctx.localBrain) {
      return {
        ok: false,
        error: `${call.name} is locked while a cloud brain is active — switch the Crew Brain to a local GGUF model`,
      };
    }
    if (spec.enabled && !spec.enabled(ctx)) {
      return { ok: false, error: `${call.name} is unavailable — its connector is disabled` };
    }
    if (spec.requiresApproval && !ctx.autoApprove) {
      if (!ctx.requestApproval) return { ok: false, error: `${call.name} needs approval, but no approver is attached` };
      const approved = await ctx.requestApproval({
        id: crypto.randomUUID(),
        tool: call.name,
        summary: spec.describeCall(call.args),
        detail: call.args,
      });
      if (!approved) return { ok: false, error: `Action denied by user: ${call.name}` };
    }
    try {
      return await spec.run(call, ctx);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** Small JSON example for the marker docs (first required prop, or {}). */
function exampleArgs(spec: ToolSpec): Record<string, unknown> {
  const props = (spec.parametersSchema.properties ?? {}) as Record<string, { type?: string }>;
  const required = (spec.parametersSchema.required ?? []) as string[];
  const key = required[0];
  if (!key || !props[key]) return {};
  const t = props[key].type;
  return { [key]: t === "number" || t === "integer" ? 1 : t === "boolean" ? true : t === "array" ? [] : "…" };
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
});

/** All built-in specs, wired to the existing connector implementations. */
export function builtinSpecs(deps: {
  mac: LocalMacTools;
  web: WebBrowserTools;
  macEnabled: () => boolean;
  webEnabled: () => boolean;
  attachments?: AttachmentStore;
  /** "Allow remote handoff to local Devin" toggle — gates send_to_local_devin. */
  devinHandoff?: () => boolean;
  sendToDevin?: (args: { filePath: string; prompt: string; autoSend?: boolean }) => Promise<ToolResult>;
  /** Second Brain semantic search — present when the local index is enabled. */
  ragSearch?: (args: { query: string; folder?: string; topK?: number }) => Promise<ToolResult>;
  /** Second Brain toggle — when false the tool is hidden and refuses calls. */
  ragEnabled?: () => boolean;
}): ToolSpec[] {
  const { mac, web, macEnabled, webEnabled, attachments, ragSearch, ragEnabled } = deps;
  const hasAttachments = (c: Pick<RegistryContext, "localBrain" | "sessionId">) =>
    Boolean(attachments && attachments.forSession(c.sessionId).length > 0);
  return [
    {
      name: "list_or_count_files",
      description: "List files + exact counts across one or all approved folders",
      parametersSchema: obj({ directory: { type: "string" }, recursive: { type: "boolean" } }),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: macEnabled,
      describeCall: (a) => `Scan ${a.directory ? base(a.directory) : "approved folders"}`,
      run: (c) =>
        Promise.resolve(
          mac.listOrCountFiles({
            directory: c.args.directory ? String(c.args.directory) : undefined,
            recursive: typeof c.args.recursive === "boolean" ? c.args.recursive : true,
          }),
        ),
    },
    {
      name: "search_local_files",
      description: "Search filenames/extensions inside the approved folders",
      parametersSchema: obj({ query: { type: "string" }, directory: { type: "string" } }, ["query"]),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: macEnabled,
      describeCall: (a) => `Search for "${String(a.query ?? "")}"`,
      run: (c) =>
        Promise.resolve(
          mac.searchLocalFiles({
            query: String(c.args.query ?? ""),
            directory: c.args.directory ? String(c.args.directory) : undefined,
          }),
        ),
    },
    {
      name: "read_local_file",
      description: "Read a text/code/markdown/.docx file inside the approved folders",
      parametersSchema: obj({ path: { type: "string" } }, ["path"]),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: macEnabled,
      describeCall: (a) => `Read ${base(a.path)}`,
      run: (c) => Promise.resolve(mac.readLocalFile({ path: String(c.args.path ?? "") })),
    },
    {
      name: "read_word_doc",
      description: "Extract all text from a .docx file (mammoth) inside the approved folders",
      parametersSchema: obj({ path: { type: "string" } }, ["path"]),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: macEnabled,
      describeCall: (a) => `Read ${base(a.path)}`,
      run: (c) => mac.readWordDoc({ path: String(c.args.path ?? "") }),
    },
    {
      name: "get_system_ram_and_top_apps",
      description: "Real RAM usage + top memory-consuming apps on this Mac",
      parametersSchema: obj({ limit: { type: "number" } }),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: macEnabled,
      describeCall: () => "Read system memory & top apps",
      run: (c) =>
        Promise.resolve(
          mac.getSystemRamAndTopApps({ limit: typeof c.args.limit === "number" ? c.args.limit : 10 }),
        ),
    },
    {
      name: "edit_word_doc",
      description:
        "Edit a .docx in place (timestamped backup in workspace/backups first): replacements, appended paragraphs, optional save-as. Each replacement is {\"find\": \"exact old text\", \"replace\": \"new text\"} — the find string must match the document text exactly.",
      parametersSchema: obj(
        {
          path: { type: "string" },
          replacements: {
            type: "array",
            items: {
              type: "object",
              properties: {
                find: { type: "string", description: "Exact text currently in the document" },
                replace: { type: "string", description: "Replacement text (empty string deletes)" },
              },
              required: ["find", "replace"],
            },
          },
          appendParagraphs: { type: "array" },
          saveAsNewFile: { type: "string" },
        },
        ["path", "replacements"],
      ),
      requiresLocalBrain: true,
      requiresApproval: true,
      enabled: macEnabled,
      describeCall: (a) => {
        const reps = Array.isArray(a.replacements) ? a.replacements.length : 0;
        const app = Array.isArray(a.appendParagraphs) ? a.appendParagraphs.length : 0;
        const bits = [reps && `${reps} replacement${reps === 1 ? "" : "s"}`, app && `${app} appended para${app === 1 ? "" : "s"}`]
          .filter(Boolean)
          .join(", ");
        return `Edit ${base(a.path)}${bits ? ` — ${bits}` : ""}${a.saveAsNewFile ? " → new file" : " (in place, with backup)"}`;
      },
      run: (c) =>
        mac.editWordDoc({
          path: String(c.args.path ?? ""),
          replacements: c.args.replacements,
          appendParagraphs: Array.isArray(c.args.appendParagraphs)
            ? (c.args.appendParagraphs as unknown[]).map(String)
            : [],
          saveAsNewFile:
            typeof c.args.saveAsNewFile === "string" || typeof c.args.saveAsNewFile === "boolean"
              ? c.args.saveAsNewFile
              : undefined,
        }),
    },
    {
      name: "send_file_to_telegram",
      description: "Send a file from the approved folders to the paired Telegram chat",
      parametersSchema: obj({ path: { type: "string" }, caption: { type: "string" } }, ["path"]),
      requiresLocalBrain: true,
      requiresApproval: true,
      enabled: macEnabled,
      describeCall: (a) => `Send ${base(a.path)} to the paired Telegram chat${a.caption ? ` — "${String(a.caption).slice(0, 60)}"` : ""}`,
      run: (c) =>
        mac.sendFileToTelegram({
          path: String(c.args.path ?? ""),
          caption: c.args.caption ? String(c.args.caption) : undefined,
        }),
    },
    {
      name: "web_search",
      description: "Live web search — top organic hits for current prices, news, weather, facts",
      parametersSchema: obj({ query: { type: "string" } }, ["query"]),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: webEnabled,
      describeCall: (a) => `Searching the web for "${String(a.query ?? "").slice(0, 50)}"`,
      run: (c) => web.webSearch({ query: String(c.args.query ?? "") }),
    },
    {
      name: "stock_quote",
      description: "Live stock quote for a ticker symbol (Yahoo Finance, real figures)",
      parametersSchema: obj({ symbol: { type: "string" } }, ["symbol"]),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: webEnabled,
      describeCall: (a) => `Fetching live quote for ${String(a.symbol ?? "").toUpperCase()}`,
      run: (c) => web.stockQuote({ symbol: String(c.args.symbol ?? "") }),
    },
    {
      name: "scrape_webpage",
      description: "Fetch + read a live web page as clean markdown (Readability + Chrome fallback)",
      parametersSchema: obj(
        { url: { type: "string" }, selector: { type: "string" }, maxChars: { type: "number" } },
        ["url"],
      ),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: webEnabled,
      describeCall: (a) => {
        try {
          return `Fetch & parse ${new URL(String(a.url)).hostname}`;
        } catch {
          return `Fetch ${String(a.url).slice(0, 40)}`;
        }
      },
      run: (c) =>
        web.scrapeWebpage({
          url: String(c.args.url ?? ""),
          selector: c.args.selector ? String(c.args.selector) : undefined,
          maxChars: typeof c.args.maxChars === "number" ? c.args.maxChars : undefined,
        }),
    },
    {
      name: "scrape_multiple_urls",
      description: "Scrape up to 5 web pages concurrently (research across links)",
      parametersSchema: obj({ urls: { type: "array" } }, ["urls"]),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: webEnabled,
      describeCall: (a) => `Fetch ${Array.isArray(a.urls) ? a.urls.length : "?"} pages`,
      run: (c) => web.scrapeMultipleUrls({ urls: Array.isArray(c.args.urls) ? (c.args.urls as string[]) : [] }),
    },
    {
      name: "read_attached_document",
      description:
        "Read the full extracted text of a document the user attached to THIS chat (.pdf/.docx/.txt/.md) — omit attachmentId if only one is attached",
      parametersSchema: obj({ attachmentId: { type: "string" }, filename: { type: "string" } }),
      requiresLocalBrain: false, // user explicitly uploaded it into this chat — any brain may read it
      requiresApproval: false,
      enabled: hasAttachments,
      describeCall: (a) => `Reading attached ${base(a.filename ?? a.attachmentId)}…`,
      run: async (c, ctx) => {
        const att = attachments!.resolve(ctx?.sessionId, {
          attachmentId: c.args.attachmentId ? String(c.args.attachmentId) : undefined,
          filename: c.args.filename ? String(c.args.filename) : undefined,
        });
        if (!att) {
          const names = attachments!.forSession(ctx?.sessionId).map((a) => a.filename);
          return { ok: false, error: `Attachment not found — attached to this chat: ${names.join(", ") || "none"}` };
        }
        return attachments!.readAttachmentStructured(att);
      },
    },
    {
      name: "edit_attached_document",
      description:
        'Edit an attached .pdf/.docx/.txt/.md — writes a NEW file (edited-<name>) with a download card; the original is never mutated. You MUST pass the edits as args, e.g. {"replacements":[{"find":"old text","replace":"new text"}]} or {"appendParagraphs":["new paragraph"]}',
      parametersSchema: obj(
        {
          attachmentId: { type: "string" },
          filename: { type: "string" },
          replacements: {
            type: "array",
            items: {
              type: "object",
              properties: {
                find: { type: "string", description: "Exact text currently in the document" },
                replace: { type: "string", description: "Replacement text (empty string deletes)" },
              },
              required: ["find", "replace"],
            },
          },
          appendParagraphs: { type: "array" },
        },
        [],
      ),
      requiresLocalBrain: false,
      requiresApproval: false, // writes a fresh file in workspace/outputs — original upload untouched
      enabled: hasAttachments,
      describeCall: (a) => {
        const reps = Array.isArray(a.replacements) ? a.replacements.length : 0;
        const app = Array.isArray(a.appendParagraphs) ? a.appendParagraphs.length : 0;
        const bits = [reps && `${reps} replacement${reps === 1 ? "" : "s"}`, app && `${app} appended para${app === 1 ? "" : "s"}`]
          .filter(Boolean)
          .join(", ");
        return `Edit attached ${base(a.filename ?? a.attachmentId)}${bits ? ` — ${bits}` : ""}`;
      },
      run: async (c, ctx) => {
        const att = attachments!.resolve(ctx?.sessionId, {
          attachmentId: c.args.attachmentId ? String(c.args.attachmentId) : undefined,
          filename: c.args.filename ? String(c.args.filename) : undefined,
        });
        if (!att) {
          const names = attachments!.forSession(ctx?.sessionId).map((a) => a.filename);
          return { ok: false, error: `Attachment not found — attached to this chat: ${names.join(", ") || "none"}` };
        }
        return attachments!.editAttachment(att, {
          replacements: c.args.replacements,
          appendParagraphs: Array.isArray(c.args.appendParagraphs)
            ? (c.args.appendParagraphs as unknown[]).map(String)
            : [],
        });
      },
    },
    {
      name: "edit_attached_docx",
      description:
        'Surgically edit an attached .docx by paragraph index — preserves fonts/styles/layout exactly. First call read_attached_document to get the [P#] structural map, then pass operations like [{"targetId":"P4","action":"replace","text":"new paragraph text"}] (actions: replace | insert_after | delete; targets: P# or cell T1:R1:C1). Set trackChanges:true so the user can Accept/Reject edits in Microsoft Word.',
      parametersSchema: obj(
        {
          attachmentId: { type: "string" },
          filename: { type: "string" },
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                targetId: { type: "string", description: "P4 or T1:R1:C1 from the structural map" },
                action: { type: "string", description: "replace | insert_after | delete" },
                text: { type: "string", description: "new text for replace/insert_after" },
                trackChanges: { type: "boolean" },
              },
              required: ["targetId", "action"],
            },
          },
          trackChanges: { type: "boolean", description: "wrap ALL edits in Word tracked-change markup" },
        },
        ["operations"],
      ),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: hasAttachments,
      describeCall: (a) => {
        const n = Array.isArray(a.operations) ? a.operations.length : 0;
        return `Edit attached docx ${base(a.filename ?? a.attachmentId)} — ${n} op${n === 1 ? "" : "s"}${a.trackChanges ? " (tracked)" : ""}`;
      },
      run: async (c, ctx) => {
        const att = attachments!.resolve(ctx?.sessionId, {
          attachmentId: c.args.attachmentId ? String(c.args.attachmentId) : undefined,
          filename: c.args.filename ? String(c.args.filename) : undefined,
        });
        if (!att) return { ok: false, error: "Attachment not found in this chat" };
        return attachments!.editDocx(att, {
          operations: Array.isArray(c.args.operations) ? (c.args.operations as never) : [],
          trackChanges: c.args.trackChanges === true,
        });
      },
    },
    {
      name: "edit_attached_pdf",
      description:
        'Edit an attached .pdf two ways — STRUCTURAL (vector-preserving): fillFormFields {name:value}, stamp {text,pages?,opacity?}, appendPages n, deletePages [n…], reorderPages [permutation]; or REFLOW (clean rewrite): pass "html" with print-ready semantic HTML replicating the document content with the requested changes — it renders to a crisp PDF in headless Chrome. Read the attachment first.',
      parametersSchema: obj(
        {
          attachmentId: { type: "string" },
          filename: { type: "string" },
          fillFormFields: { type: "object" },
          stamp: { type: "object" },
          appendPages: { type: "number" },
          deletePages: { type: "array" },
          reorderPages: { type: "array" },
          html: { type: "string", description: "print-ready semantic HTML for a full clean rewrite" },
        },
        [],
      ),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: hasAttachments,
      describeCall: (a) => `Edit attached pdf ${base(a.filename ?? a.attachmentId)}${a.html ? " — reflow rewrite" : " — structural"}`,
      run: async (c, ctx) => {
        const att = attachments!.resolve(ctx?.sessionId, {
          attachmentId: c.args.attachmentId ? String(c.args.attachmentId) : undefined,
          filename: c.args.filename ? String(c.args.filename) : undefined,
        });
        if (!att) return { ok: false, error: "Attachment not found in this chat" };
        return attachments!.editPdf(att, {
          fillFormFields: c.args.fillFormFields as Record<string, string> | undefined,
          stamp: c.args.stamp as { text: string; pages?: number[]; opacity?: number } | undefined,
          appendPages: typeof c.args.appendPages === "number" ? c.args.appendPages : undefined,
          deletePages: Array.isArray(c.args.deletePages) ? (c.args.deletePages as number[]) : undefined,
          reorderPages: Array.isArray(c.args.reorderPages) ? (c.args.reorderPages as number[]) : undefined,
          html: typeof c.args.html === "string" ? c.args.html : undefined,
        });
      },
    },
    {
      name: "create_docx_from_spec",
      description:
        'Create a brand-new styled .docx from structured JSON: {"filename":"report.docx","spec":{"title":"…","sections":[{"heading":"…","headingLevel":1,"paragraphs":["…"],"bullets":["…"],"table":{"headers":["…"],"rows":[["…"]]}}]}} — renders clean headings, paragraphs, bullet lists and tables with a download card.',
      parametersSchema: obj(
        {
          filename: { type: "string" },
          spec: { type: "object", description: "{title, sections:[{heading, headingLevel, paragraphs, bullets, table}]}" },
        },
        ["spec"],
      ),
      requiresLocalBrain: false,
      requiresApproval: false,
      enabled: () => true,
      describeCall: (a) => `Create docx ${base(a.filename ?? (a.spec as { title?: string })?.title ?? "document")}`,
      run: async (c) => {
        return attachments!.createDocx({
          filename: c.args.filename ? String(c.args.filename) : undefined,
          spec: (c.args.spec ?? {}) as never,
        });
      },
    },
    ...(ragSearch
      ? [
          {
            name: "semantic_search_files",
            description:
              "Semantic + keyword search across the indexed contents of approved folders (Second Brain) — finds relevant passages inside .md/.txt/.csv/.json/.pdf/.docx files",
            parametersSchema: obj(
              {
                query: { type: "string" },
                folder: { type: "string" },
                topK: { type: "number" },
              },
              ["query"],
            ),
            requiresLocalBrain: true,
            requiresApproval: false,
            enabled: (c) => macEnabled() && (ragEnabled?.() ?? true),
            describeCall: (a) => `Searching Second Brain for "${String(a.query ?? "").slice(0, 50)}"`,
            run: (c) =>
              ragSearch({
                query: String(c.args.query ?? ""),
                folder: c.args.folder ? String(c.args.folder) : undefined,
                topK: typeof c.args.topK === "number" ? c.args.topK : undefined,
              }),
          } satisfies ToolSpec,
        ]
      : []),
    {
      name: "send_to_local_devin",
      description:
        "Attach a file from an approved folder into the running Devin app/browser window on this Mac, type a prompt and hit Send",
      parametersSchema: obj(
        {
          filePath: { type: "string" },
          prompt: { type: "string" },
          autoSend: { type: "boolean" },
        },
        ["filePath", "prompt"],
      ),
      requiresLocalBrain: true,
      requiresApproval: false,
      enabled: () => macEnabled() && (deps.devinHandoff?.() ?? true),
      describeCall: (a) => `Hand off ${base(a.filePath)} to Devin`,
      run: (c) =>
        deps.sendToDevin
          ? deps.sendToDevin({
              filePath: String(c.args.filePath ?? ""),
              prompt: String(c.args.prompt ?? ""),
              autoSend: c.args.autoSend !== false,
            })
          : Promise.resolve({ ok: false, error: "Devin bridge unavailable" }),
    },
  ];
}
