import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignedLinkStore } from "../src/links.js";
import { callMcpTool, dispatchRpc, type MobileBridgeDeps } from "../src/mcpServer.js";
import { sendToLocalDevin } from "../src/connectors/devinBridge.js";
import { LocalMacTools } from "../src/connectors/localMac.js";
import { WorkspaceStore } from "../src/workspace/store.js";
import { DEFAULT_CONFIG, type AppConfig } from "../src/config.js";

let dir: string;
let allowed: string;
let inside: string;
let outside: string;
let store: SignedLinkStore;
let macTools: LocalMacTools;
let workspace: WorkspaceStore;
let configGet: AppConfig;

const fakeProvider = (ready = true) => ({
  id: "local" as const,
  modelName: "fake-gguf",
  isReady: () => ready,
  readyHint: () => (ready ? undefined : "no model"),
  generateTurn: async () => "A two-line fake summary.",
});

function deps(over: Partial<MobileBridgeDeps> = {}): MobileBridgeDeps {
  return {
    config: { get: () => configGet, update: (p) => ({ ...configGet, ...p }) },
    workspace,
    macTools,
    links: store,
    provider: () => fakeProvider() as never,
    localBrain: () => true,
    localBase: () => "http://localhost:4123",
    publicBase: () => undefined,
    ...over,
  };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-mb-"));
  allowed = path.join(dir, "allowed");
  fs.mkdirSync(allowed, { recursive: true });
  inside = path.join(allowed, "report.txt");
  fs.writeFileSync(inside, "quarterly report contents here");
  outside = path.join(dir, "secret.txt");
  fs.writeFileSync(outside, "nope");

  configGet = structuredClone(DEFAULT_CONFIG);
  configGet.connectors.mobileBridge = {
    enabled: true,
    apiToken: "lc_mcp_test",
    linkSecret: "test-secret",
    linkTtlSec: 900,
  };
  macTools = new LocalMacTools({
    allowedPaths: () => [allowed],
    isLocalBrain: () => true,
  });
  store = new SignedLinkStore("test-secret", (p) => macTools.isAllowed(p));
  workspace = new WorkspaceStore(path.join(dir, "workspace"));
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("SignedLinkStore", () => {
  it("mints + verifies a token for an allowed path", () => {
    const r = store.mint(inside, 900);
    expect("token" in r).toBe(true);
    if ("token" in r) {
      const v = store.verify(r.token, "report.txt");
      expect("path" in v && v.path).toBe(inside);
    }
  });

  it("refuses to mint for a path outside the allowlist", () => {
    const r = store.mint(outside, 900);
    expect("error" in r).toBe(true);
  });

  it("rejects tampered tokens", () => {
    const r = store.mint(inside, 900);
    if (!("token" in r)) throw new Error("mint failed");
    const tampered = `${r.token.slice(0, -3)}abc`;
    const v = store.verify(tampered, "report.txt");
    expect("code" in v && v.code).toBe(403);
  });

  it("rejects an expired token with 401", () => {
    const r = store.mint(inside, 30);
    if (!("token" in r)) throw new Error("mint failed");
    // Forge an already-expired payload with a valid signature.
    const payload = Buffer.from(JSON.stringify({ p: inside, e: 1 }), "utf8").toString("base64url");
    const sig = (store as unknown as { sig(p: string): string }).sig(payload);
    const v = store.verify(`${payload}.${sig}`, "report.txt");
    expect("code" in v && v.code).toBe(401);
  });

  it("rejects a filename mismatch", () => {
    const r = store.mint(inside, 900);
    if (!("token" in r)) throw new Error("mint failed");
    const v = store.verify(r.token, "other.txt");
    expect("code" in v && v.code).toBe(403);
  });

  it("dies when the folder leaves the allowlist", () => {
    const narrow = new SignedLinkStore("test-secret", () => false);
    const r = store.mint(inside, 900);
    if (!("token" in r)) throw new Error("mint failed");
    const v = narrow.verify(r.token, "report.txt");
    expect("code" in v && v.code).toBe(403);
  });
});

describe("MCP JSON-RPC dispatch", () => {
  it("answers initialize + tools/list", async () => {
    const init = await dispatchRpc(deps(), { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init).toMatchObject({ result: { serverInfo: { name: "localcrew-mobile-bridge" } } });
    const list = (await dispatchRpc(deps(), { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      "ask_local_crew",
      "get_desktop_file",
      "list_workspace_notes",
      "send_to_local_devin",
    ]);
  });

  it("notifications get no response; unknown methods error", async () => {
    expect(await dispatchRpc(deps(), { jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    const r = await dispatchRpc(deps(), { jsonrpc: "2.0", id: 9, method: "nope/method" });
    expect(r).toMatchObject({ error: { code: -32601 } });
  });
});

describe("MCP tools", () => {
  it("get_desktop_file finds, summarizes and links an allowed file", async () => {
    const r = (await callMcpTool(deps(), "get_desktop_file", { query: "report" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("report.txt");
    expect(r.content[0].text).toContain("/dl/");
  });

  it("get_desktop_file rejects files outside approved folders", async () => {
    const r = (await callMcpTool(deps(), "get_desktop_file", { query: "secret" })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });

  it("privacy lock: get_desktop_file + send_to_local_devin suspend on a cloud brain", async () => {
    const locked = deps({ localBrain: () => false });
    const f = (await callMcpTool(locked, "get_desktop_file", { query: "report" })) as { isError?: boolean };
    const d = (await callMcpTool(locked, "send_to_local_devin", {
      filePath: inside,
      prompt: "hi",
    })) as { isError?: boolean };
    expect(f.isError).toBe(true);
    expect(d.isError).toBe(true);
  });

  it("list_workspace_notes returns saved notes", async () => {
    workspace.saveNote({
      title: "Bridge test note",
      sessionId: "s1",
      agents: ["builder"],
      model: "fake",
      tags: ["mcp"],
      body: "note body here",
    });
    const r = (await callMcpTool(deps(), "list_workspace_notes", {})) as { content: Array<{ text: string }> };
    expect(r.content[0].text).toContain("Bridge test note");
  });

  it("ask_local_crew answers through the provider", async () => {
    const r = (await callMcpTool(deps(), "ask_local_crew", { prompt: "hello" })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toBe("A two-line fake summary.");
  });
});

describe("sendToLocalDevin", () => {
  const allow = (p: string) => p.startsWith(allowed);

  it("rejects a missing prompt", async () => {
    const r = await sendToLocalDevin({ filePath: inside, prompt: " ", isAllowed: allow });
    expect(r.ok).toBe(false);
  });

  it("rejects a file outside the allowlist", async () => {
    const r = await sendToLocalDevin({ filePath: outside, prompt: "hi", isAllowed: allow });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/approved folders/);
  });

  it("rejects a nonexistent file", async () => {
    const r = await sendToLocalDevin({ filePath: path.join(allowed, "nope.txt"), prompt: "hi", isAllowed: allow });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not found/i);
  });
});
