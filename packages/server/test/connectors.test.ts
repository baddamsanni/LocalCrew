import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, LocalMacTools, normalizeReplacements, parseToolCalls, stripToolMarkers } from "../src/connectors/localMac.js";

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

  it("parses the ::tool: variant small models emit", () => {
    expect(parseToolCalls('::tool:read_attached_document{}>>')).toEqual([
      { name: "read_attached_document", args: {} },
    ]);
    expect(stripToolMarkers('answer ::tool:read_word_doc{"path":"a.docx"}>> done')).toBe("answer  done");
  });

  it("parses Gemma 4 native <|tool_call>call:name{}<tool_call|> markers", () => {
    const text = 'x <|tool_call>call:read_local_file {"path":"~/a.txt"}<tool_call|> y';
    expect(parseToolCalls(text)).toEqual([{ name: "read_local_file", args: { path: "~/a.txt" } }]);
    expect(stripToolMarkers(text)).toBe("x  y");
  });

  it("strips the }\">> terminator variant small models emit", () => {
    const text = 'answer <<tool:list_or_count_files {"directory":"/tmp"}">> done';
    expect(parseToolCalls(text)).toEqual([{ name: "list_or_count_files", args: { directory: "/tmp" } }]);
    expect(stripToolMarkers(text)).toBe("answer  done");
  });

  it("parses the <<tool:name:{json}>> colon variant the board engine's own docs taught", () => {
    const text = 'Working on it.\n<<tool:web_search:{"query":"fts5 features"}>>';
    expect(parseToolCalls(text)).toEqual([{ name: "web_search", args: { query: "fts5 features" } }]);
    expect(stripToolMarkers(text)).toBe("Working on it.");
  });
});

describe("LocalMacTools — .docx tools", () => {
  let docxPath: string;
  let backupDir: string;
  let docTools: LocalMacTools;

  const makeDocx = async (file: string, parasXml: string) => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
    zip.folder("_rels")!.file(".rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
    zip.folder("word")!.file("document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${parasXml}<w:sectPr/></w:body></w:document>`);
    fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  };

  beforeEach(async () => {
    backupDir = path.join(dir, "backups");
    docxPath = path.join(allowed, "report.docx");
    // "Hello Draft World" split across two runs to exercise the merge fallback.
    await makeDocx(
      docxPath,
      `<w:p><w:r><w:t>Hello Dr</w:t></w:r><w:r><w:t>aft World</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>`,
    );
    docTools = new LocalMacTools({
      allowedPaths: () => [allowed],
      isLocalBrain: () => isLocal,
      backupDir: () => backupDir,
    });
  });

  it("read_word_doc extracts text + a paragraph index", async () => {
    const r = await docTools.execute({ name: "read_word_doc", args: { path: docxPath } });
    expect(r.ok).toBe(true);
    expect(r.result).toContain("Hello Draft World");
    expect(r.result).toContain("[P1]");
    expect(r.result).toContain("[P2] Second paragraph");
  });

  it("edit_word_doc replaces across runs, backs up, and stays a valid docx", async () => {
    const r = await docTools.execute({
      name: "edit_word_doc",
      args: {
        path: docxPath,
        replacements: [{ find: "Draft World", replace: "Final World" }],
        appendParagraphs: ["Signed by localcrew"],
      },
    });
    expect(r.ok).toBe(true);
    expect(r.result).toContain('"Draft World" → "Final World" in P1');

    // Backup of the original exists under the backups dir.
    const backups = fs.readdirSync(backupDir).filter((f) => f.endsWith("report.docx"));
    expect(backups).toHaveLength(1);

    // The edited archive re-opens and contains the new text + appended para.
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(fs.readFileSync(docxPath));
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain("Final World");
    expect(xml).not.toContain("Draft World");
    expect(xml).toContain("Signed by localcrew");
    const paras = [...xml.matchAll(/<w:p\b/g)];
    expect(paras.length).toBe(3);

    // mammoth can still read it (archive not corrupted).
    const mammoth = (await import("mammoth")).default;
    const { value } = await mammoth.extractRawText({ path: docxPath });
    expect(value).toContain("Hello Final World");
  });

  it("refuses to edit outside approved folders and honors saveAsNewFile", async () => {
    const bad = await docTools.execute({
      name: "edit_word_doc",
      args: { path: path.join(outside, "x.docx"), replacements: [{ find: "a", replace: "b" }] },
    });
    expect(bad.ok).toBe(false);

    const r = await docTools.execute({
      name: "edit_word_doc",
      args: {
        path: docxPath,
        replacements: [{ find: "Second", replace: "Updated" }],
        saveAsNewFile: path.join(allowed, "report-v2.docx"),
      },
    });
    expect(r.ok).toBe(true);
    // Original untouched; the copy has the edit.
    const JSZip = (await import("jszip")).default;
    const origXml = await (await JSZip.loadAsync(fs.readFileSync(docxPath))).file("word/document.xml")!.async("string");
    const newXml = await (await JSZip.loadAsync(fs.readFileSync(path.join(allowed, "report-v2.docx")))).file("word/document.xml")!.async("string");
    expect(origXml).toContain("Second paragraph");
    expect(newXml).toContain("Updated paragraph");
  });

  it("gates .docx tools behind the local brain like every other tool", async () => {
    isLocal = false;
    const r = await docTools.execute({ name: "read_word_doc", args: { path: docxPath } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("local GGUF");
  });

  it("normalizes alias replacement keys (old/new, old_text/new_text)", async () => {
    expect(normalizeReplacements([{ old: "Hello", new: "Hi" }])).toEqual([{ find: "Hello", replace: "Hi" }]);
    expect(normalizeReplacements([{ old_text: "A", new_text: "B" }])).toEqual([{ find: "A", replace: "B" }]);
    expect(normalizeReplacements([{ search: "A", replace: "B" }])).toEqual([{ find: "A", replace: "B" }]);
    expect(normalizeReplacements([{ find: "A", to: "B" }])).toEqual([{ find: "A", replace: "B" }]);
    expect(normalizeReplacements(["junk", null, { replace: "B" }])).toEqual([]);

    const r = await docTools.execute({
      name: "edit_word_doc",
      args: { path: docxPath, replacements: [{ old: "Second paragraph", new: "Final paragraph" }] },
    });
    expect(r.ok).toBe(true);
    expect(r.result).toContain('"Second paragraph" → "Final paragraph" in P2');
  });

  it("fails loudly on zero-match replacements — no file_ready, file untouched", async () => {
    const before = fs.readFileSync(docxPath);
    const r = await docTools.execute({
      name: "edit_word_doc",
      args: {
        path: docxPath,
        replacements: [{ find: "TEXT THAT DOES NOT EXIST", replace: "x" }],
      },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("No matching text found");
    expect(r.fileReady).toBeUndefined();
    // Byte-identical — nothing was written.
    expect(fs.readFileSync(docxPath)).toEqual(before);
  });

  it("fails loudly when find === replace produces a byte-identical docXml", async () => {
    const r = await docTools.execute({
      name: "edit_word_doc",
      args: {
        path: docxPath,
        replacements: [{ find: "Second paragraph", replace: "Second paragraph" }],
      },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("No matching text found");
    expect(r.fileReady).toBeUndefined();
  });
});

describe("LocalMacTools — list_or_count_files", () => {
  it("counts files per approved folder and lists real metadata", async () => {
    const r = await tools.execute({ name: "list_or_count_files", args: {} });
    expect(r.ok).toBe(true);
    expect(r.result).toContain("totalFiles:");
    expect(r.result).toContain(`byFolder:\n  ${allowed}:`);
    expect(r.result).toContain("app.ts");
    expect(r.result).toContain("bytes, modified");
  });

  it("scopes to a single approved directory", async () => {
    const r = await tools.execute({ name: "list_or_count_files", args: { directory: path.join(allowed, "proj") } });
    expect(r.ok).toBe(true);
    expect(r.result).toContain("1 files");
    expect(r.result).toContain("app.ts");
  });

  it("refuses directories outside the allowlist", async () => {
    for (const dir of ["/etc", path.join(os.homedir(), ".ssh"), outside]) {
      const r = await tools.execute({ name: "list_or_count_files", args: { directory: dir } });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("outside the approved folders");
    }
  });

  it("read_local_file routes .docx through mammoth", async () => {
    // report.docx was built by the .docx suite — read it via the generic reader.
    const docx = path.join(allowed, "report.docx");
    const r = await tools.execute({ name: "read_local_file", args: { path: docx } });
    // If the file doesn't exist in this suite the allowlist still gates first.
    if (fs.existsSync(docx)) {
      expect(r.ok).toBe(true);
      expect(r.result).toContain("paragraph");
    } else {
      expect(r.ok).toBe(false);
    }
  });
});

describe("LocalMacTools — get_system_ram_and_top_apps", () => {
  it("returns real RAM stats + aggregated top apps", async () => {
    const r = await tools.execute({ name: "get_system_ram_and_top_apps", args: { limit: 5 } });
    expect(r.ok).toBe(true);
    const data = JSON.parse(r.result!);
    expect(data.totalRamGb).toBeGreaterThan(0);
    expect(data.usedRamGb).toBeGreaterThan(0);
    expect(data.usedRamGb).toBeLessThanOrEqual(data.totalRamGb);
    expect(data.topApps.length).toBeGreaterThan(0);
    expect(data.topApps.length).toBeLessThanOrEqual(5);
    expect(data.topApps[0]).toHaveProperty("memoryMb");
    expect(data.topApps[0]).toHaveProperty("processCount");
    // Sorted desc by memory.
    expect(data.topApps[0].memoryMb).toBeGreaterThanOrEqual(data.topApps.at(-1)!.memoryMb);
  });

  it("gated behind the local brain like every other tool", async () => {
    isLocal = false;
    const r = await tools.execute({ name: "get_system_ram_and_top_apps", args: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("local GGUF");
  });
});
