import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, LocalMacTools, parseToolCalls, stripToolMarkers } from "../src/connectors/localMac.js";

let dir: string;
let allowed: string;
let outside: string;
let isLocal = true;
let tools: LocalMacTools;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-mac-"));
  allowed = path.join(dir, "allowed");
  outside = path.join(dir, "outside");
  fs.mkdirSync(allowed, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(allowed, "resume.pdf"), "pdf-bytes");
  fs.writeFileSync(path.join(allowed, "notes.md"), "# notes");
  fs.mkdirSync(path.join(allowed, "proj"));
  fs.writeFileSync(path.join(allowed, "proj", "app.ts"), "code");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  isLocal = true;
  tools = new LocalMacTools({
    allowedPaths: () => [allowed],
    isLocalBrain: () => isLocal,
  });
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("LocalMacTools — local-brain gate", () => {
  it("blocks every tool while a cloud brain is active", async () => {
    isLocal = false;
    for (const call of [
      { name: "search_local_files", args: { query: "resume" } },
      { name: "read_local_file", args: { path: path.join(allowed, "notes.md") } },
      { name: "send_file_to_telegram", args: { path: path.join(allowed, "resume.pdf") } },
    ]) {
      const r = await tools.execute(call);
      expect(r.ok).toBe(false);
      expect(r.error).toContain("local GGUF");
    }
  });

  it("lets tools run when the local brain is active", async () => {
    const r = await tools.execute({ name: "search_local_files", args: { query: "resume" } });
    expect(r.ok).toBe(true);
    expect(r.result).toContain("resume.pdf");
  });
});

describe("LocalMacTools — folder allowlist", () => {
  it("rejects paths outside approved folders", async () => {
    const r = await tools.execute({ name: "read_local_file", args: { path: path.join(outside, "secret.txt") } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("outside the approved folders");
  });

  it("rejects traversal attempts escaping the allowlist", async () => {
    const r = await tools.execute({
      name: "read_local_file",
      args: { path: path.join(allowed, "..", "outside", "secret.txt") },
    });
    expect(r.ok).toBe(false);
  });

  it("reads files inside approved folders", async () => {
    const r = await tools.execute({ name: "read_local_file", args: { path: path.join(allowed, "notes.md") } });
    expect(r.ok).toBe(true);
    expect(r.result).toContain("# notes");
  });

  it("searches recursively but never leaves approved roots", async () => {
    const r = await tools.execute({ name: "search_local_files", args: { query: "app" } });
    expect(r.ok).toBe(true);
    expect(r.result).toContain(path.join("proj", "app.ts"));

    const bad = await tools.execute({
      name: "search_local_files",
      args: { query: "secret", directory: outside },
    });
    expect(bad.ok).toBe(false);
  });

  it("expands ~ against the real homedir", () => {
    expect(expandHome("~/x")).toBe(path.join(os.homedir(), "x"));
  });
});

describe("tool markers", () => {
  it("parses <<tool:…>> markers and strips them from visible text", () => {
    const text = 'Let me look.\n<<tool:search_local_files {"query":"resume","directory":"~/Desktop"}>>';
    expect(parseToolCalls(text)).toEqual([
      { name: "search_local_files", args: { query: "resume", directory: "~/Desktop" } },
    ]);
    expect(stripToolMarkers(text)).toBe("Let me look.");
  });

  it("ignores malformed markers", () => {
    expect(parseToolCalls("<<tool:x {broken>>")).toEqual([]);
  });
});
