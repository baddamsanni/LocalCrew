import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceStore } from "../src/workspace/store.js";

let dirs: string[] = [];
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localcrew-ws-"));
  dirs.push(dir);
  return new WorkspaceStore(dir);
}
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("WorkspaceStore — chat sessions", () => {
  it("creates, appends, lists and reloads sessions", () => {
    const ws = tmpStore();
    const s = ws.createSession({ title: "launch a site", provider: "local", model: "Gemma 3 4B" });
    ws.appendMessage(s.id, { role: "user", content: "launch a site", ts: new Date().toISOString() });
    ws.appendMessage(s.id, { role: "assistant", agent: "coordinator", content: "On it", ts: new Date().toISOString() });

    const list = ws.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: s.id, messageCount: 2, provider: "local" });

    // Fresh instance over the same dir → sessions survive "restarts".
    const ws2 = new WorkspaceStore(ws.dir);
    const reloaded = ws2.getSession(s.id)!;
    expect(reloaded.messages.map((m) => m.content)).toEqual(["launch a site", "On it"]);
    expect(reloaded.messages[1]?.agent).toBe("coordinator");
  });

  it("persists mode, artifacts and note chips", () => {
    const ws = tmpStore();
    const s = ws.createSession({ title: "t", provider: "local", model: "m", mode: "builder" });
    ws.appendArtifact(s.id, { name: "architect", title: "Spec", output: "out", ts: new Date().toISOString() });
    ws.appendMessage(s.id, {
      role: "assistant",
      agent: "system",
      content: "Note saved: x",
      ts: new Date().toISOString(),
      kind: "note",
      noteFile: "2026-01-01-x.md",
    });

    const reloaded = new WorkspaceStore(ws.dir).getSession(s.id)!;
    expect(reloaded.mode).toBe("builder");
    expect(reloaded.artifacts?.[0]?.name).toBe("architect");
    expect(reloaded.messages[0]?.kind).toBe("note");
    expect(reloaded.messages[0]?.noteFile).toBe("2026-01-01-x.md");
    expect(new WorkspaceStore(ws.dir).listSessions()[0]?.mode).toBe("builder");
  });

  it("deletes sessions", () => {
    const ws = tmpStore();
    const s = ws.createSession({ title: "t", provider: "local", model: "m" });
    expect(ws.deleteSession(s.id)).toBe(true);
    expect(ws.listSessions()).toHaveLength(0);
    expect(ws.getSession(s.id)).toBeUndefined();
  });
});

describe("WorkspaceStore — notes", () => {
  const noteInput = {
    title: "My First Deliverable!",
    sessionId: "sess-1",
    agents: ["coordinator", "strategist", "builder"] as const,
    model: "local:Gemma 3 27B",
    tags: ["launch", "web"],
    body: "# Result\n\nDid the thing.",
  };

  it("writes a dated markdown file with YAML frontmatter", () => {
    const ws = tmpStore();
    const meta = ws.saveNote({ ...noteInput, agents: [...noteInput.agents] });
    const today = new Date().toISOString().slice(0, 10);
    expect(meta.file).toMatch(new RegExp(`^${today}-my-first-deliverable\\.md$`));

    const note = ws.getNote(meta.file)!;
    expect(note.title).toBe("My First Deliverable!");
    expect(note.agents).toEqual(["coordinator", "strategist", "builder"]);
    expect(note.model).toBe("local:Gemma 3 27B");
    expect(note.tags).toEqual(["launch", "web"]);
    expect(note.content).toContain("---");
    expect(note.content).toContain("# Result");
  });

  it("dedupes colliding file names", () => {
    const ws = tmpStore();
    const a = ws.saveNote({ ...noteInput, agents: ["coordinator"] });
    const b = ws.saveNote({ ...noteInput, agents: ["coordinator"] });
    expect(a.file).not.toBe(b.file);
  });

  it("lists, searches and filters notes", () => {
    const ws = tmpStore();
    ws.saveNote({ ...noteInput, agents: ["coordinator"] });
    ws.saveNote({ ...noteInput, title: "Second note", tags: ["research"], body: "# Other\n\nDifferent body", agents: ["builder"] });

    expect(ws.listNotes()).toHaveLength(2);
    expect(ws.listNotes({ tag: "research" })).toHaveLength(1);
    expect(ws.listNotes({ q: "deliverable" })).toHaveLength(1);
    expect(ws.listNotes({ q: "different body" })).toHaveLength(1);
    expect(ws.listNotes({ date: "1999-01-01" })).toHaveLength(0);
    expect(ws.allTags().sort()).toEqual(["launch", "research", "web"]);
  });

  it("rejects path traversal on getNote", () => {
    const ws = tmpStore();
    expect(ws.getNote("../secret.md")).toBeUndefined();
    expect(ws.getNote("../../etc/passwd.md")).toBeUndefined();
    expect(ws.getNote("nope.md")).toBeUndefined();
  });
});
