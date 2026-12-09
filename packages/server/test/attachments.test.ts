import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AttachmentStore } from "../src/attachments.js";

let dir: string;
let store: AttachmentStore;
let uploadsDir: string;
let outputsDir: string;

async function makeDocx(paras: string[]): Promise<Buffer> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  const body = paras
    .map((t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`)
    .join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function makePdf(text: string): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(text, { x: 54, y: 700, size: 12, font });
  return Buffer.from(await doc.save());
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-att-"));
  uploadsDir = path.join(dir, "uploads");
  outputsDir = path.join(dir, "outputs");
  store = new AttachmentStore({ uploads: () => uploadsDir, outputs: () => outputsDir });
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("AttachmentStore — upload + parse", () => {
  it("rejects unsupported extensions and empty files", async () => {
    await expect(store.save(Buffer.from("x"), "evil.exe", "application/octet-stream")).rejects.toThrow("Unsupported");
    await expect(store.save(Buffer.alloc(0), "a.pdf", "application/pdf")).rejects.toThrow("Empty");
  });

  it("parses a .docx: text + paragraph count", async () => {
    const buf = await makeDocx(["Hello world", "Draft contract v1", "Signed: Bob"]);
    const att = await store.save(buf, "contract.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(att.text).toContain("Draft contract v1");
    expect(att.pageCount).toBe(3);
    expect(att.previewSnippet.length).toBeGreaterThan(0);
    expect(fs.existsSync(att.path)).toBe(true);
    expect(path.basename(att.path)).toContain("contract.docx");
  });

  it("parses a .pdf: text + page count", async () => {
    const att = await store.save(await makePdf("Quarterly revenue is 42 million"), "report.pdf", "application/pdf");
    expect(att.text).toContain("42 million");
    expect(att.pageCount).toBe(1);
  });

  it("parses .txt/.md as utf8", async () => {
    const att = await store.save(Buffer.from("# Notes\n\nplain text"), "notes.md", "text/markdown");
    expect(att.text).toContain("plain text");
  });
});

describe("AttachmentStore — session binding + resolve", () => {
  it("binds ids to a session and resolves by id / filename / sole attachment", async () => {
    const buf = await makeDocx(["only doc"]);
    const a = await store.save(buf, "solo.docx", "application/octet-stream");
    store.bindSession([a.id], "sess-1");
    expect(store.forSession("sess-1").map((x) => x.id)).toEqual([a.id]);
    expect(store.resolve("sess-1", {})?.id).toBe(a.id); // sole attachment
    expect(store.resolve("sess-1", { attachmentId: a.id })?.id).toBe(a.id);
    expect(store.resolve("sess-1", { filename: "solo" })?.id).toBe(a.id);
    expect(store.resolve("other-session", {})).toBeUndefined();
  });
});

describe("AttachmentStore — editAttachment", () => {
  it("edits a .docx surgically, writes edited-<name>, keeps the original intact", async () => {
    const buf = await makeDocx(["Status: Draft", "Body paragraph"]);
    const att = await store.save(buf, "status.docx", "application/octet-stream");
    store.bindSession([att.id], "sess-2");

    const res = await store.editAttachment(att, {
      replacements: [{ find: "Draft", replace: "Final" }],
      appendParagraphs: ["Reviewed by the crew"],
    });
    expect(res.ok).toBe(true);
    expect(res.fileReady?.filename).toBe("edited-status.docx");
    expect(res.fileReady?.downloadUrl).toBe("/api/files/download/edited-status.docx");
    expect(res.fileReady?.diffSummary).toContain('"Draft" → "Final"');
    expect(res.preview?.beforeText).toContain("Status: Draft");
    expect(res.preview?.afterText).toContain("Status: Final");

    // Edited docx parses and contains the new text; original upload untouched.
    const out = path.join(outputsDir, "edited-status.docx");
    expect(fs.existsSync(out)).toBe(true);
    const mammoth = (await import("mammoth")).default;
    const { value } = await mammoth.extractRawText({ path: out });
    expect(value).toContain("Status: Final");
    expect(value).toContain("Reviewed by the crew");
    expect(att.text).toContain("Status: Draft");
  });

  it("rebuilds a revised .pdf via pdf-lib", async () => {
    const att = await store.save(await makePdf("The price is 100 dollars"), "price.pdf", "application/pdf");
    store.bindSession([att.id], "sess-3");
    const res = await store.editAttachment(att, {
      replacements: [{ find: "100 dollars", replace: "120 dollars" }],
    });
    expect(res.ok).toBe(true);
    expect(res.fileReady?.filename).toBe("edited-price.pdf");
    const out = path.join(outputsDir, "edited-price.pdf");
    expect(fs.statSync(out).size).toBeGreaterThan(500);
    // Re-open with pdf-lib — must be a valid PDF.
    const { PDFDocument } = await import("pdf-lib");
    const doc = await PDFDocument.load(fs.readFileSync(out));
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
  }, 15000);

  it("edits a .txt attachment as a plain rewrite", async () => {
    const att = await store.save(Buffer.from("alpha beta gamma"), "list.txt", "text/plain");
    const res = await store.editAttachment(att, { replacements: [{ find: "beta", replace: "BETA" }] });
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(outputsDir, "edited-list.txt"), "utf8")).toBe("alpha BETA gamma");
  });

  it("refuses an edit with no replacements/appends", async () => {
    const att = await store.save(Buffer.from("x"), "n.txt", "text/plain");
    const res = await store.editAttachment(att, {});
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Nothing to do");
  });

  it("normalizes alias keys (old/new) like the docx path", async () => {
    const att = await store.save(Buffer.from("alpha beta gamma"), "alias.txt", "text/plain");
    const res = await store.editAttachment(att, {
      replacements: [{ old: "beta", new: "BETA" } as { find: string; replace: string }],
    });
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(outputsDir, "edited-alias.txt"), "utf8")).toBe("alpha BETA gamma");
  });

  it("fails loudly on zero-match replacements — no file_ready emitted", async () => {
    const att = await store.save(Buffer.from("alpha beta gamma"), "nomatch.txt", "text/plain");
    const res = await store.editAttachment(att, {
      replacements: [{ find: "NOT PRESENT", replace: "x" }],
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("No matching text found");
    expect(res.fileReady).toBeUndefined();
    // No edited- file was produced.
    expect(fs.existsSync(path.join(outputsDir, "edited-nomatch.txt"))).toBe(false);
  });

  it("fails loudly on a .docx zero-match edit", async () => {
    const att = await store.save(await makeDocx(["Status: Draft"]), "nomatch.docx", "application/octet-stream");
    const res = await store.editAttachment(att, {
      replacements: [{ find: "NOT IN DOC", replace: "x" }],
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("No matching text found");
    expect(res.fileReady).toBeUndefined();
    expect(fs.existsSync(path.join(outputsDir, "edited-nomatch.docx"))).toBe(false);
  });
});
