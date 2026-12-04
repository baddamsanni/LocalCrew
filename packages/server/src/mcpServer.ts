import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SignedLinkStore } from "./links.js";
import type { AppConfig } from "./config.js";
import type { LocalMacTools } from "./connectors/localMac.js";
import type { WorkspaceStore } from "./workspace/store.js";
import type { LLMProvider } from "./providers/types.js";
import { runConnectorTurn } from "./connectors/runner.js";
import { runChat, type CrewEvent } from "./orchestrator/orchestrator.js";
import { sendToLocalDevin } from "./connectors/devinBridge.js";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "localcrew-mobile-bridge", version: "0.1.0" };
const INLINE_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
};

/** Everything the MCP bridge + signed-link routes need from app.ts. */
export interface MobileBridgeDeps {
  config: { get(): AppConfig; update(p: Partial<AppConfig>): AppConfig };
  workspace: WorkspaceStore;
  macTools: LocalMacTools;
  links: SignedLinkStore;
  /** Active brain — localBrain() false ⇒ file/devin tools suspended. */
  provider: () => LLMProvider;
  localBrain: () => boolean;
  /** Localhost base used when no tunnel is configured. */
  localBase: () => string;
  /** Public tunnel base (cloudflared / tailscale) or undefined. */
  publicBase: () => string | undefined;
  /** Optional Telegram mirror for get_desktop_file. */
  sendDocument?: (filePath: string, caption?: string) => Promise<void>;
  /** Registry-backed tool execution for agent-mode ask_local_crew turns. */
  executeTool?: (call: { name: string; args: Record<string, unknown> }) => Promise<{ ok: boolean; result?: string; error?: string }>;
  describeTools?: () => string;
  log?: (msg: string) => void;
}

const text = (s: string) => ({ content: [{ type: "text", text: s }] });
const errText = (s: string) => ({ content: [{ type: "text", text: s }], isError: true });

/** Where signed links point: public tunnel when set, else localhost. */
export function publicBase(deps: MobileBridgeDeps): string {
  const pub = deps.publicBase()?.replace(/\/+$/, "");
  return pub || deps.localBase();
}

function signedFileUrl(deps: MobileBridgeDeps, absPath: string): { url?: string; error?: string } {
  const ttl = deps.config.get().connectors.mobileBridge.linkTtlSec || 900;
  const r = deps.links.mint(absPath, ttl);
  if ("error" in r) return { error: r.error };
  const name = encodeURIComponent(path.basename(absPath));
  return { url: `${publicBase(deps)}/dl/${encodeURIComponent(r.token)}/${name}` };
}

// ---- tools ------------------------------------------------------------------

const TOOL_DEFS = [
  {
    name: "ask_local_crew",
    description:
      "Ask localcrew's active on-device model a question or run an agent task (Q&A / Agent / Builder). Local Mac file tools are available in agent mode while a local brain is active.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to ask or do" },
        mode: { type: "string", enum: ["qa", "agent", "builder"], description: "Default qa" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "get_desktop_file",
    description:
      "Find a file in the approved folders (Desktop/Documents/Downloads/workspace), summarize it with the local model, and return a signed 15-minute preview/download link for your phone.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filename or keyword to search for" },
        folder: { type: "string", description: "Optional approved folder to search first" },
        sendToTelegram: { type: "boolean", description: "Also send the file to the paired Telegram chat" },
      },
      required: ["query"],
    },
  },
  {
    name: "list_workspace_notes",
    description: "Browse saved localcrew workspace notes (Markdown) — returns titles, tags, dates and content.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Optional keyword filter" } },
    },
  },
  {
    name: "send_to_local_devin",
    description:
      "Attach a local file (inside approved folders) into the running Devin app/browser window on this Mac, type a prompt and hit Send.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Absolute path inside an approved folder" },
        prompt: { type: "string", description: "Prompt to type into Devin's chat box" },
        autoSend: { type: "boolean", description: "Press Return after typing (default true)" },
      },
      required: ["filePath", "prompt"],
    },
  },
] as const;

const PRIVACY_LOCK_MSG =
  "Suspended — a Cloud brain is active. Switch localcrew's Crew Brain to a local GGUF model so your Mac files never leave this computer.";

export async function callMcpTool(
  deps: MobileBridgeDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const bridge = deps.config.get().connectors.mobileBridge;

  switch (name) {
    case "ask_local_crew": {
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) return errText("prompt is required");
      const provider = deps.provider();
      if (!provider.isReady()) return errText(`Crew brain not ready: ${provider.readyHint() ?? "load a model"}`);

      const mode = args.mode === "agent" || args.mode === "builder" ? args.mode : "qa";
      const files: Array<{ filename: string; url: string }> = [];

      if (mode === "builder") {
        // Full Builder pipeline over MCP — collect the streamed events.
        const session = deps.workspace.createSession({
          title: `MCP: ${prompt.slice(0, 50)}`,
          provider: provider.id,
          model: provider.modelName,
          mode: "builder",
        });
        let lastText = "";
        const emit = (evt: CrewEvent) => {
          if (evt.type === "agent:token") lastText += evt.text;
          if (evt.type === "file_ready") {
            const out = path.join(deps.workspace.dir, "outputs", evt.file.fileId);
            const { url } = signedFileUrl(deps, out);
            if (url) files.push({ filename: evt.file.filename, url });
          }
        };
        const result = await runChat({
          sessionId: session.id,
          prompt,
          mode: "builder",
          history: [],
          provider,
          emit,
          recordMessage: (agent, content) =>
            void deps.workspace.appendMessage(session.id, {
              role: "assistant",
              agent,
              content,
              ts: new Date().toISOString(),
              modelUsed: provider.modelName,
            }),
        });
        const body = lastText || result.outcome;
        return text(
          `${body || "(no output)"}${files.length ? `\n\nFiles:\n${files.map((f) => `- ${f.filename}: ${f.url}`).join("\n")}` : ""}`,
        );
      }

      // qa / agent — one connector turn; agent mode gets the local tool loop.
      const tools =
        mode === "agent"
          ? {
              execute: async (call: { name: string; args: Record<string, unknown> }) => {
                const r = await deps.executeTool?.(call);
                return r ?? { ok: false, error: "tools unavailable" };
              },
              describeForPrompt: () => deps.describeTools?.() ?? "",
            }
          : undefined;
      const reply = await runConnectorTurn({
        provider,
        history: [],
        prompt,
        tools,
      });
      return text(reply || "(empty reply)");
    }

    case "get_desktop_file": {
      if (!deps.localBrain()) return errText(PRIVACY_LOCK_MSG);
      const query = String(args.query ?? "").trim();
      if (!query) return errText("query is required");
      const folder = args.folder ? String(args.folder) : undefined;
      const search = deps.macTools.searchLocalFiles({ query, directory: folder });
      if (!search.ok) return errText(search.error ?? "search failed");
      const hits = (search.result ?? "")
        .split("\n")
        .map((l) => l.replace(/^-\s+/, "").trim())
        .filter((l) => l.startsWith("/"));
      // First real FILE hit (skip directory matches).
      const file = hits.find((h) => {
        try {
          return fs.statSync(h).isFile();
        } catch {
          return false;
        }
      });
      if (!file) return errText(`No file matching "${query}" in approved folders.`);

      // Concise local-model summary over a snippet (binary files → metadata).
      let snippet = "";
      const ext = path.extname(file).toLowerCase();
      if ([".txt", ".md", ".json", ".csv", ".log", ".ts", ".js", ".py", ".html", ".xml", ".yaml", ".yml"].includes(ext)) {
        try {
          snippet = fs.readFileSync(file, "utf8").slice(0, 4000);
        } catch {
          /* fall through */
        }
      } else if (ext === ".docx") {
        const r = await deps.macTools.readLocalFile({ path: file });
        if (r.ok) snippet = (r.result ?? "").slice(0, 4000);
      }
      const stat = fs.statSync(file);
      let summary = "";
      const provider = deps.provider();
      if (snippet && provider.isReady()) {
        summary = await provider.generateTurn({
          systemPrompt: "You summarize a file in 1-2 plain sentences for its owner on their phone. No preamble.",
          messages: [{ role: "user", content: `File: ${path.basename(file)}\n\n${snippet}` }],
          maxTokens: 160,
        });
      }
      if (!summary.trim()) {
        summary = `${path.basename(file)} — ${(stat.size / 1024).toFixed(1)} KB, modified ${stat.mtime.toISOString().slice(0, 10)}`;
      }

      const { url, error } = signedFileUrl(deps, file);
      if (error) return errText(error);

      if (args.sendToTelegram && deps.sendDocument) {
        try {
          await deps.sendDocument(file, path.basename(file));
        } catch {
          /* mirror is best-effort */
        }
      }
      const ttlMin = Math.round((deps.config.get().connectors.mobileBridge.linkTtlSec || 900) / 60);
      return text(
        `${summary}\n\n📄 ${path.basename(file)} (${(stat.size / 1024).toFixed(1)} KB)\n🔗 ${url}\n(expires in ${ttlMin} min)`,
      );
    }

    case "list_workspace_notes": {
      const q = args.query ? String(args.query) : undefined;
      const metas = deps.workspace.listNotes({ q }).slice(0, 20);
      if (!metas.length) return text("No workspace notes found.");
      const rows = metas.map((m) => {
        const note = deps.workspace.getNote(m.file);
        const body = note?.content.replace(/^---[\s\S]*?---\s*/, "").trim().slice(0, 600) ?? m.excerpt;
        return `### ${m.title} (${m.date})\nfile: ${m.file} | tags: ${m.tags.join(", ") || "-"}\n${body}`;
      });
      return text(rows.join("\n\n"));
    }

    case "send_to_local_devin": {
      if (!deps.localBrain()) return errText(PRIVACY_LOCK_MSG);
      if (!bridge.enabled) return errText("Mobile MCP Bridge is disabled — enable it in Connectors");
      const r = await sendToLocalDevin({
        filePath: String(args.filePath ?? ""),
        prompt: String(args.prompt ?? ""),
        autoSend: args.autoSend !== false,
        isAllowed: (p) => deps.macTools.isAllowed(p),
      });
      return r.ok
        ? text(`${r.result}\nwindow: ${r.targetWindow ?? "?"} | attached: ${r.attachedFile ?? "-"}`)
        : errText(r.error ?? "handoff failed");
    }

    default:
      return errText(`Unknown tool: ${name}`);
  }
}

// ---- JSON-RPC dispatch --------------------------------------------------------

interface RpcReq {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

export async function dispatchRpc(deps: MobileBridgeDeps, req: RpcReq): Promise<Record<string, unknown> | undefined> {
  const id = req.id ?? null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (req.method) {
    case "initialize":
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOL_DEFS });
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const a = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const out = await callMcpTool(deps, name, a);
      return reply(out);
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return undefined; // notifications — no response
    default:
      return req.id !== undefined ? fail(-32601, `method not found: ${req.method}`) : undefined;
  }
}

// ---- routes -------------------------------------------------------------------

function bearerOk(req: FastifyRequest, token: string): boolean {
  const h = req.headers.authorization ?? "";
  if (h === `Bearer ${token}`) return true;
  const q = (req.query as { token?: string })?.token;
  return typeof q === "string" && q === token; // SSE clients that can't set headers
}

export function registerMobileBridgeRoutes(app: FastifyInstance, deps: MobileBridgeDeps): void {
  const authed = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const b = deps.config.get().connectors.mobileBridge;
    if (!b.enabled) {
      void reply.code(404).send({ error: "Mobile MCP Bridge is disabled" });
      return false;
    }
    if (!bearerOk(req, b.apiToken)) {
      void reply.code(401).send({ error: "missing or invalid Bearer token" });
      return false;
    }
    return true;
  };

  // Streamable-HTTP MCP endpoint — JSON-RPC in, JSON or SSE out.
  app.post("/mcp", async (req, reply) => {
    if (!authed(req, reply)) return;
    const msgs = Array.isArray(req.body) ? (req.body as RpcReq[]) : [req.body as RpcReq];
    const out: Record<string, unknown>[] = [];
    for (const m of msgs) {
      try {
        const r = await dispatchRpc(deps, m ?? {});
        if (r !== undefined) out.push(r);
      } catch (e) {
        out.push({
          jsonrpc: "2.0",
          id: m?.id ?? null,
          error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
        });
      }
    }
    if (!out.length) return reply.code(202).send();
    const accept = String(req.headers.accept ?? "");
    if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "mcp-protocol-version": PROTOCOL_VERSION,
      });
      for (const r of out) reply.raw.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
      return reply.raw.end();
    }
    return reply.send(Array.isArray(req.body) ? out : out[0]);
  });

  // Legacy SSE transport — client opens the stream, then POSTs to /mcp.
  app.get("/mcp/sse", (req, reply) => {
    if (!authed(req, reply)) return;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "access-control-allow-origin": "*",
    });
    const b = deps.config.get().connectors.mobileBridge;
    reply.raw.write(`event: endpoint\ndata: ${JSON.stringify(`/mcp?token=${b.apiToken}`)}\n\n`);
    const hb = setInterval(() => reply.raw.write(": hb\n\n"), 15000);
    req.raw.on("close", () => clearInterval(hb));
  });

  // Signed file downloads — signature carries the auth; no Bearer needed.
  app.get<{ Params: { token: string; filename: string } }>("/dl/:token/:filename", async (req, reply) => {
    const b = deps.config.get().connectors.mobileBridge;
    if (!b.enabled) return reply.code(404).send({ error: "Mobile MCP Bridge is disabled" });
    const v = deps.links.verify(decodeURIComponent(req.params.token), decodeURIComponent(req.params.filename));
    if ("error" in v) return reply.code(v.code).send({ error: v.error });
    const ext = path.extname(v.path).toLowerCase();
    const type = INLINE_TYPES[ext];
    const name = path.basename(v.path);
    try {
      const stat = fs.statSync(v.path);
      reply.header("content-type", type ?? "application/octet-stream");
      reply.header("content-length", stat.size);
      reply.header(
        "content-disposition",
        `${type ? "inline" : "attachment"}; filename="${name.replace(/"/g, "'")}"`,
      );
      return reply.send(fs.createReadStream(v.path));
    } catch {
      return reply.code(404).send({ error: "file no longer exists" });
    }
  });
}

// ---- outbound tunnel ------------------------------------------------------------

/**
 * Best-effort public tunnel so the phone can reach this laptop:
 *  - user-provided `publicUrl` (Tailscale Funnel / named tunnel) wins;
 *  - `tunnelToken` runs `cloudflared tunnel run --token <t>`;
 *  - `useTunnel` spawns a `cloudflared tunnel --url <local>` quick tunnel and
 *    scrapes the trycloudflare hostname from stderr.
 */
export class TunnelManager {
  private proc?: ChildProcess;
  private url?: string;
  private error?: string;

  constructor(
    private deps: MobileBridgeDeps,
    private port: number,
  ) {}

  get status(): { url?: string; running: boolean; error?: string; mode: "custom" | "cloudflared" | "none" } {
    const b = this.deps.config.get().connectors.mobileBridge;
    if (b.publicUrl) return { url: b.publicUrl.replace(/\/+$/, ""), running: true, mode: "custom" };
    return { url: this.url, running: Boolean(this.proc && !this.proc.killed), error: this.error, mode: this.url ? "cloudflared" : "none" };
  }

  start(): void {
    this.stop();
    const b = this.deps.config.get().connectors.mobileBridge;
    if (!b.enabled || b.publicUrl) return;
    const args = b.tunnelToken
      ? ["tunnel", "run", "--token", b.tunnelToken]
      : b.useTunnel
        ? ["tunnel", "--url", `http://localhost:${this.port}`, "--no-autoupdate"]
        : undefined;
    if (!args) return;
    try {
      this.proc = spawn("cloudflared", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      this.error = `cloudflared not found — install it (brew install cloudflared) or paste a Tunnel Token / Tailscale Funnel URL`;
      this.deps.log?.(`[tunnel] ${this.error} (${e})`);
      return;
    }
    const onData = (chunk: Buffer) => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(chunk.toString());
      if (m && !this.url) {
        this.url = m[0];
        this.deps.log?.(`[tunnel] live: ${this.url}`);
      }
    };
    this.proc.stdout?.on("data", onData);
    this.proc.stderr?.on("data", onData);
    this.proc.on("error", () => {
      this.error = "cloudflared not found — install it (brew install cloudflared) or paste a Tunnel Token / Tailscale Funnel URL";
      this.proc = undefined;
    });
    this.proc.on("exit", () => {
      this.url = undefined;
      this.proc = undefined;
    });
  }

  stop(): void {
    try {
      this.proc?.kill();
    } catch {
      /* dead already */
    }
    this.proc = undefined;
    this.url = undefined;
  }
}
