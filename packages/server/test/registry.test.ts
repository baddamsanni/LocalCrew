import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalMacTools } from "../src/connectors/localMac.js";
import { WebBrowserTools } from "../src/connectors/webBrowser.js";
import { builtinSpecs, ToolRegistry, type RegistryContext, type ToolSpec } from "../src/tools/registry.js";

let dir: string;
let allowed: string;
let registry: ToolRegistry;
let localBrain = true;
let macOn = true;
let webOn = true;

const ctx = (patch: Partial<RegistryContext> = {}): RegistryContext => ({ localBrain, ...patch });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-reg-"));
  allowed = path.join(dir, "allowed");
  fs.mkdirSync(allowed, { recursive: true });
  fs.writeFileSync(path.join(allowed, "notes.md"), "# hi");
  localBrain = true;
  macOn = true;
  webOn = true;

  const mac = new LocalMacTools({ allowedPaths: () => [allowed], isLocalBrain: () => localBrain });
  const web = new WebBrowserTools({ isEnabled: () => webOn, engine: () => "auto" });
  registry = new ToolRegistry();
  for (const spec of builtinSpecs({ mac, web, macEnabled: () => macOn, webEnabled: () => webOn })) {
    registry.register(spec);
  }
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("ToolRegistry — local-brain gate", () => {
  it("exposes only cloud-safe tools to a cloud brain", () => {
    localBrain = false;
    const names = registry.available(ctx()).map((s) => s.name);
    expect(names).toContain("scrape_webpage");
    expect(names).not.toContain("read_local_file");
    expect(names).not.toContain("edit_word_doc");
  });

  it("refuses local tools at call time on a cloud brain", async () => {
    localBrain = false;
    const r = await registry.execute({ name: "read_local_file", args: { path: `${allowed}/notes.md` } }, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/locked|cloud/i);
  });

  it("describes only usable tools in the prompt block", () => {
    localBrain = false;
    const block = registry.describeForPrompt(ctx());
    expect(block).toContain("scrape_webpage");
    expect(block).not.toContain("edit_word_doc");
  });

  it("still runs local tools when the local brain is active", async () => {
    const r = await registry.execute({ name: "read_local_file", args: { path: `${allowed}/notes.md` } }, ctx());
    expect(r.ok).toBe(true);
  });
});

describe("ToolRegistry — approvals", () => {
  const editCall = () => ({
    name: "edit_word_doc",
    args: { path: `${allowed}/x.docx`, replacements: [{ find: "a", replace: "b" }] },
  });

  it("pauses mutating tools until the approver resolves", async () => {
    let asked = 0;
    const requestApproval = async () => {
      asked++;
      return false; // denied
    };
    const r = await registry.execute(editCall(), ctx({ requestApproval }));
    expect(asked).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/denied/i);
  });

  it("executes after an approve decision and passes a summary + detail", async () => {
    let req: { tool: string; summary: string; detail: Record<string, unknown> } | undefined;
    const requestApproval = async (r: { tool: string; summary: string; detail: Record<string, unknown> }) => {
      req = r;
      return true;
    };
    // The tool will fail on a fake .docx — what matters is that it ran past the gate.
    const r = await registry.execute(editCall(), ctx({ requestApproval }));
    expect(req?.tool).toBe("edit_word_doc");
    expect(req?.summary).toMatch(/x\.docx/);
    expect(req?.detail.path).toBe(`${allowed}/x.docx`);
    expect(r.ok).toBe(false); // invalid docx — but not an approval error
    expect(r.error).not.toMatch(/denied|approval/i);
  });

  it("skips the card entirely when auto-approve is on", async () => {
    let asked = 0;
    const r = await registry.execute(editCall(), ctx({ autoApprove: true, requestApproval: async () => ((asked = 1), false) }));
    expect(asked).toBe(0);
    expect(r.error).not.toMatch(/denied/i);
  });

  it("fails closed when no approver is attached", async () => {
    const r = await registry.execute(editCall(), ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/approv/i);
  });

  it("never gates read-only tools", async () => {
    let asked = 0;
    await registry.execute(
      { name: "read_local_file", args: { path: `${allowed}/notes.md` } },
      ctx({ requestApproval: async () => ((asked = 1), false) }),
    );
    expect(asked).toBe(0);
  });
});

describe("ToolRegistry — dynamic (MCP-style) specs", () => {
  it("registers and dispatches dynamic specs", async () => {
    const spec: ToolSpec = {
      name: "mcp_srv-fs_read_file",
      description: "Filesystem: read a file",
      parametersSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      requiresLocalBrain: true,
      requiresApproval: false,
      describeCall: () => "MCP fs.read_file",
      run: async (call) => ({ ok: true, result: `read ${String(call.args.path)}` }),
    };
    registry.register(spec);
    const r = await registry.execute({ name: spec.name, args: { path: "/x" } }, ctx());
    expect(r.ok).toBe(true);
    expect(r.result).toBe("read /x");
    expect(registry.describeForPrompt(ctx())).toContain("mcp_srv-fs_read_file");
  });

  it("suspends localOnly MCP tools on a cloud brain too", async () => {
    registry.register({
      name: "mcp_srv-x",
      description: "x",
      parametersSchema: { type: "object" },
      requiresLocalBrain: true,
      requiresApproval: false,
      describeCall: () => "x",
      run: async () => ({ ok: true }),
    });
    localBrain = false;
    expect(registry.available(ctx()).map((s) => s.name)).not.toContain("mcp_srv-x");
    const r = await registry.execute({ name: "mcp_srv-x", args: {} }, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/locked|cloud/i);
  });

  it("unregisterByPrefix removes a whole server's tools", async () => {
    for (const n of ["mcp_srv-a", "mcp_srv-b", "other_tool"]) {
      registry.register({
        name: n,
        description: n,
        parametersSchema: { type: "object" },
        requiresLocalBrain: false,
        requiresApproval: false,
        describeCall: () => n,
        run: async () => ({ ok: true }),
      });
    }
    expect(registry.unregisterByPrefix("mcp_srv-")).toBe(2);
    expect(registry.has("mcp_srv-a")).toBe(false);
    expect(registry.has("mcp_srv-b")).toBe(false);
    expect(registry.has("other_tool")).toBe(true);
  });
});

describe("ToolRegistry — connector gates + unknown tools", () => {
  it("reports unknown tools as errors, never throws", async () => {
    const r = await registry.execute({ name: "nope", args: {} }, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown/i);
  });

  it("hides tools of a disabled connector", async () => {
    webOn = false;
    const names = registry.available(ctx()).map((s) => s.name);
    expect(names).not.toContain("scrape_webpage");
    const r = await registry.execute({ name: "scrape_webpage", args: { url: "https://example.com" } }, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/disabled/i);
  });
});

describe("ToolRegistry — semantic_search_files (Second Brain)", () => {
  const buildWithRag = (ragEnabled?: () => boolean) => {
    const mac = new LocalMacTools({ allowedPaths: () => [allowed], isLocalBrain: () => localBrain });
    const web = new WebBrowserTools({ isEnabled: () => webOn, engine: () => "auto" });
    const r = new ToolRegistry();
    for (const spec of builtinSpecs({
      mac,
      web,
      macEnabled: () => macOn,
      webEnabled: () => webOn,
      ragSearch: async () => ({ ok: true, result: "hit" }),
      ragEnabled,
    })) {
      r.register(spec);
    }
    return r;
  };

  it("is registered, local-brain gated, and cloud brains can't see it", async () => {
    const r = buildWithRag();
    localBrain = true;
    expect(r.available(ctx()).map((s) => s.name)).toContain("semantic_search_files");
    localBrain = false;
    expect(r.available(ctx()).map((s) => s.name)).not.toContain("semantic_search_files");
    const res = await r.execute({ name: "semantic_search_files", args: { query: "x" } }, ctx());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/locked|cloud/i);
  });

  it("disappears when the Second Brain toggle is off", () => {
    const r = buildWithRag(() => false);
    expect(r.available(ctx()).map((s) => s.name)).not.toContain("semantic_search_files");
  });

  it("runs ragSearch with query/folder/topK passthrough", async () => {
    let seen: Record<string, unknown> | undefined;
    const mac = new LocalMacTools({ allowedPaths: () => [allowed], isLocalBrain: () => localBrain });
    const web = new WebBrowserTools({ isEnabled: () => webOn, engine: () => "auto" });
    const r = new ToolRegistry();
    for (const spec of builtinSpecs({
      mac,
      web,
      macEnabled: () => macOn,
      webEnabled: () => webOn,
      ragSearch: async (a) => {
        seen = a as unknown as Record<string, unknown>;
        return { ok: true, result: "ok" };
      },
    })) {
      r.register(spec);
    }
    const res = await r.execute(
      { name: "semantic_search_files", args: { query: "lease fees", folder: allowed, topK: 3 } },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(seen).toMatchObject({ query: "lease fees", folder: allowed, topK: 3 });
  });
});
