import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpClient } from "../src/connectors/mcp.js";
import type { McpServerConfig } from "../src/config.js";

const FAKE_SERVER = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue; // notification
    let result;
    if (msg.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake" } };
    else if (msg.method === "tools/list") result = { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] };
    else if (msg.method === "tools/call") {
      const t = msg.params?.arguments?.text ?? "";
      result = t === "__fail__"
        ? { isError: true, content: [{ type: "text", text: "tool exploded" }] }
        : { content: [{ type: "text", text: "echoed:" + t }] };
    }
    else { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } }) + "\\n"); continue; }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }
});
`;

let dir: string;
let script: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-mcp-"));
  script = path.join(dir, "fake-mcp.js");
  fs.writeFileSync(script, FAKE_SERVER);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const stdioCfg = (): McpServerConfig => ({
  id: "mcp-fake",
  name: "fake",
  transport: "stdio",
  command: process.execPath,
  args: [script],
  enabled: true,
  localOnly: true,
});

describe("McpClient — stdio transport", () => {
  it("initializes and lists tools", async () => {
    const c = new McpClient(stdioCfg());
    const tools = await c.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("echo");
    await c.dispose();
  });

  it("calls a tool and unwraps the text content", async () => {
    const c = new McpClient(stdioCfg());
    const r = await c.callTool("echo", { text: "hello world" });
    expect(r).toEqual({ ok: true, result: "echoed:hello world" });
    await c.dispose();
  });

  it("surfaces isError tool results as failures", async () => {
    const c = new McpClient(stdioCfg());
    const r = await c.callTool("echo", { text: "__fail__" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("tool exploded");
    await c.dispose();
  });

  it("fails cleanly when the command does not exist", async () => {
    const c = new McpClient({ ...stdioCfg(), command: "definitely-not-a-real-binary-xyz" });
    const r = await c.callTool("echo", { text: "x" });
    expect(r.ok).toBe(false);
    await c.dispose();
  });
});

describe("McpClient — http transport", () => {
  it("speaks JSON-RPC over POST", async () => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }));
        } else if (msg.method === "tools/list") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "http_tool" }] } }));
        } else if (msg.method === "tools/call") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: `http:${msg.params.arguments.q}` }] },
            }),
          );
        } else {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      const c = new McpClient({
        id: "mcp-http",
        name: "httpfake",
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        enabled: true,
        localOnly: false,
      });
      expect((await c.listTools())[0].name).toBe("http_tool");
      const r = await c.callTool("http_tool", { q: "abc" });
      expect(r).toEqual({ ok: true, result: "http:abc" });
    } finally {
      server.close();
    }
  });
});
