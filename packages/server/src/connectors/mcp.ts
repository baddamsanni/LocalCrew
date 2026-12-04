import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "../config.js";
import type { ToolResult } from "./localMac.js";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const REQUEST_TIMEOUT_MS = 20_000;
const CLIENT_INFO = { name: "localcrew", version: "0.1.0" };
const PROTOCOL_VERSION = "2025-03-26";

/**
 * Minimal MCP client. stdio transport speaks newline-delimited JSON-RPC 2.0;
 * the http transport POSTs JSON-RPC to a streamable-HTTP endpoint and reads
 * either a plain JSON body or an SSE `data:` payload back.
 */
export class McpClient {
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buffer = "";
  private ready = false;
  private connecting?: Promise<void>;
  private lastError?: string;

  constructor(private cfg: McpServerConfig) {}

  get id(): string {
    return this.cfg.id;
  }

  get status(): { id: string; name: string; connected: boolean; error?: string } {
    return { id: this.cfg.id, name: this.cfg.name, connected: this.ready, error: this.lastError };
  }

  async listTools(): Promise<McpToolInfo[]> {
    await this.ensureConnected();
    const res = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] };
    return res.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      await this.ensureConnected();
      const res = (await this.request("tools/call", { name, arguments: args })) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const text = (res.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      return res.isError ? { ok: false, error: text || "MCP tool reported an error" } : { ok: true, result: text || "(no output)" };
    } catch (e) {
      this.dropConnection();
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async dispose(): Promise<void> {
    this.dropConnection();
  }

  // ---- transport ------------------------------------------------------------

  private ensureConnected(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (!this.connecting) this.connecting = this.connect().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private async connect(): Promise<void> {
    if (this.cfg.transport === "stdio") {
      if (!this.cfg.command) throw new Error(`MCP server "${this.cfg.name}" has no command`);
      this.proc = spawn(this.cfg.command, this.cfg.args ?? [], {
        env: { ...process.env, ...this.cfg.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.buffer = "";
      this.proc.stdout.setEncoding("utf8");
      this.proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
      this.proc.stderr?.on("data", () => undefined); // server logs — ignore
      this.proc.on("exit", () => this.dropConnection());
      this.proc.on("error", (e) => this.failAll(e));
    }
    try {
      const res = (await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      })) as { protocolVersion?: string };
      if (!res || typeof res !== "object") throw new Error("empty initialize response");
      this.notify("notifications/initialized", {});
      this.ready = true;
      this.lastError = undefined;
    } catch (e) {
      this.dropConnection();
      throw e;
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line || line.startsWith("//")) continue;
      try {
        this.dispatch(JSON.parse(line) as JsonRpcResponse);
      } catch {
        /* non-JSON noise on stdout — ignore */
      }
    }
  }

  private dispatch(msg: JsonRpcResponse): void {
    const id = typeof msg.id === "number" ? msg.id : undefined;
    if (id === undefined) return; // notification — ignored
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0" as const, id, method, params };
    if (this.cfg.transport === "http") return this.httpRequest(payload);
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin.writable) return reject(new Error("MCP stdio process is not running"));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  private async httpRequest(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.cfg.url) throw new Error(`MCP server "${this.cfg.name}" has no url`);
    const res = await fetch(this.cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) {
      const text = await res.text();
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const msg = JSON.parse(line.slice(5)) as JsonRpcResponse;
        if (msg.error) throw new Error(msg.error.message);
        if (msg.result !== undefined) return msg.result;
      }
      throw new Error("MCP SSE response carried no result");
    }
    const msg = (await res.json()) as JsonRpcResponse;
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    if (this.cfg.transport === "stdio") this.proc?.stdin.write(payload + "\n");
    else void fetch(this.cfg.url!, { method: "POST", headers: { "content-type": "application/json" }, body: payload }).catch(() => undefined);
  }

  private failAll(e: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
  }

  private dropConnection(): void {
    this.ready = false;
    this.failAll(new Error("MCP connection closed"));
    try {
      this.proc?.kill();
    } catch {
      /* already dead */
    }
    this.proc = undefined;
  }
}
