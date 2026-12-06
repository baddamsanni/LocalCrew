import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { normalizeReplacements, type ToolResult } from "./connectors/localMac.js";
import {
  patchDocxXml,
  replaceInDocxXml,
  scanDocx,
  validateDocxXml,
  createDocxFromSpec,
  type DocxOperation,
  type DocxSpec,
} from "./docs/docxEngine.js";
import { editPdfStructural, extractPdfText, reflowPdf, type PdfStructuralOps } from "./docs/pdfEngine.js";

const escXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const unescXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function paragraphTexts(docXml: string): string[] {
  const paras: string[] = [];
  for (const pm of docXml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    const runs = [...pm[0].matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)];
    paras.push(runs.map((r) => unescXml(r[1])).join(""));
  }
  return paras;
}

export const UPLOAD_EXTS = new Set([".pdf", ".docx", ".txt", ".md"]);
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface Attachment {
  id: string;
  /** Original user-facing name (e.g. resume.docx). */
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** Absolute path under workspace/uploads. */
  path: string;
  /** Extracted full text (pdf-parse / mammoth / utf8). */
  text: string;
  /** PDF page count or .docx paragraph count. */
  pageCount?: number;
  previewSnippet: string;
  /** Chat session this file is bound to (set on send). */
  sessionId?: string;
  ts: string;
}

/** Card streamed on file_ready + persisted on the assistant message. */
export interface FileCard {
  fileId: string;
  filename: string;
  sizeBytes: number;
  downloadUrl: string;
  diffSummary?: string;
  /** Before/after text so "View Diff" can open the Workbench diff tab. */
  beforeText?: string;
  afterText?: string;
  /** Original on-disk file (in-place edits) — powers "Reveal in Finder". */
  revealPath?: string;
  /** PDF edit pipeline — structural (vector-preserving) or reflow. */
  mode?: string;
  /** Inline preview endpoints for the before/after PDF viewer. */
  beforeUrl?: string;
  afterUrl?: string;
}

const ext = (name: string) => path.extname(name).toLowerCase();
const safeName = (name: string) => path.basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";

/** Extract text + structure metadata for one uploaded file. */
async function parseFile(absPath: string, mimeType: string): Promise<{ text: string; pageCount?: number }> {
  const e = ext(absPath);
  if (e === ".pdf") {
    const parser = new PDFParse({ data: new Uint8Array(fs.readFileSync(absPath)) });
    try {
      const res = await parser.getText();
      return { text: res.text, pageCount: res.total };
    } finally {
      await parser.destroy();
    }
  }
  if (e === ".docx") {
    const mammoth = (await import("mammoth")).default;
    const { value: text } = await mammoth.extractRawText({ path: absPath });
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(fs.readFileSync(absPath));
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    return { text, pageCount: paragraphTexts(docXml).length };
  }
  if (e === ".txt" || e === ".md" || mimeType.startsWith("text/")) {
    return { text: fs.readFileSync(absPath, "utf8") };
  }
  throw new Error(`Unsupported file type: ${e || mimeType}`);
}

/**
 * Store for user-attached documents. Originals live in workspace/uploads,
 * edited copies in workspace/outputs. Everything is in-memory indexed and
 * re-scanned lazily by id — no DB table needed.
 */
interface IndexEntry {
  id: string;
  filename: string;
  storedName: string;
  mimeType: string;
  sizeBytes: number;
  pageCount?: number;
  sessionId?: string;
  ts: string;
}

export class AttachmentStore {
  private byId = new Map<string, Attachment>();

  constructor(
    private dirs: {
      uploads: () => string;
      outputs: () => string;
    },
  ) {}

  private indexPath(): string {
    return path.join(this.dirs.uploads(), "index.json");
  }

  private readIndex(): IndexEntry[] {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath(), "utf8")) as IndexEntry[];
    } catch {
      return [];
    }
  }

  private writeIndex(): void {
    const entries = [...this.byId.values()].map((a) => ({
      id: a.id,
      filename: a.filename,
      storedName: path.basename(a.path),
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      pageCount: a.pageCount,
      sessionId: a.sessionId,
      ts: a.ts,
    }));
    fs.mkdirSync(this.dirs.uploads(), { recursive: true });
    fs.writeFileSync(this.indexPath(), JSON.stringify(entries, null, 2));
  }

  /** Rebuild the in-memory map from the persisted index + text sidecars. */
  rescan(): void {
    for (const e of this.readIndex()) {
      const abs = path.join(this.dirs.uploads(), e.storedName);
      if (this.byId.has(e.id) || !fs.existsSync(abs)) continue;
      let text = "";
      const sidecar = `${abs}.txt`;
      try {
        text = fs.existsSync(sidecar) ? fs.readFileSync(sidecar, "utf8") : "";
      } catch {
        /* re-parse lazily below */
      }
      this.byId.set(e.id, {
        id: e.id,
        filename: e.filename,
        mimeType: e.mimeType,
        sizeBytes: e.sizeBytes,
        path: abs,
        text,
        pageCount: e.pageCount,
        previewSnippet: text.replace(/\s+/g, " ").trim().slice(0, 240),
        sessionId: e.sessionId,
        ts: e.ts,
      });
    }
  }

  /** Save + parse an uploaded buffer. Throws on unsupported/oversized files. */
  async save(buf: Buffer, filename: string, mimeType: string): Promise<Attachment> {
    const e = ext(filename);
    if (!UPLOAD_EXTS.has(e)) throw new Error(`Unsupported file type "${e || filename}" — attach a .pdf, .docx, .txt or .md`);
    if (buf.length === 0) throw new Error("Empty file");
    if (buf.length > MAX_UPLOAD_BYTES) throw new Error(`File too large — max ${MAX_UPLOAD_BYTES / 1024 ** 2} MB`);

    const id = crypto.randomUUID().slice(0, 8);
    const dir = this.dirs.uploads();
    fs.mkdirSync(dir, { recursive: true });
    const stored = `${id}-${safeName(filename)}`;
    const abs = path.join(dir, stored);
    fs.writeFileSync(abs, buf);

    const parsed = await parseFile(abs, mimeType);
    const att: Attachment = {
      id,
      filename: safeName(filename),
      mimeType,
      sizeBytes: buf.length,
      path: abs,
      text: parsed.text,
      pageCount: parsed.pageCount,
      previewSnippet: parsed.text.replace(/\s+/g, " ").trim().slice(0, 240),
      ts: new Date().toISOString(),
    };
    this.byId.set(id, att);
    fs.writeFileSync(`${abs}.txt`, parsed.text, "utf8"); // text cache — survives restarts
    this.writeIndex();
    return att;
  }

  get(id: string): Attachment | undefined {
    return this.byId.get(id);
  }

  forSession(sessionId?: string): Attachment[] {
    if (!sessionId) return [];
    return [...this.byId.values()].filter((a) => a.sessionId === sessionId);
  }

  /** Link uploaded files to the chat session they were sent in. */
  bindSession(ids: string[], sessionId: string): Attachment[] {
    const bound: Attachment[] = [];
    for (const id of ids) {
      const a = this.byId.get(id);
      if (a) {
        a.sessionId = sessionId;
        bound.push(a);
      }
    }
    if (bound.length) this.writeIndex();
    return bound;
  }

  /**
   * Resolve an attachment for a turn: id → filename match → sole attachment.
   * A wrong/invented id is NOT fatal — models often pass the filename as the
   * id, so we fall through to fuzzy matching instead of returning undefined.
   */
  resolve(sessionId: string | undefined, arg: { attachmentId?: string; filename?: string }): Attachment | undefined {
    const pool = this.forSession(sessionId);
    if (arg.attachmentId) {
      const hit = pool.find((a) => a.id === arg.attachmentId) ?? this.byId.get(arg.attachmentId);
      if (hit) return hit;
    }
    const wanted = String(arg.filename ?? arg.attachmentId ?? "").toLowerCase();
    if (wanted) {
      const hit = pool.find(
        (a) => a.filename.toLowerCase() === wanted || a.filename.toLowerCase().includes(wanted) || wanted.includes(a.id),
      );
      if (hit) return hit;
    }
    return pool.length === 1 ? pool[0] : undefined;
  }

  /** read_attached_document — for .docx returns a paragraph-indexed structural
   *  map ([P1], [P2 | Heading1], [P7 | T1:R2:C1]) the model can target with
   *  edit operations; other types return extracted text, capped for context. */
  async readAttachmentStructured(att: Attachment): Promise<ToolResult> {
    if (ext(att.filename) === ".docx") {
      try {
        const JSZip = (await import("jszip")).default;
        const zip = await JSZip.loadAsync(fs.readFileSync(att.path));
        const parts: string[] = [];
        const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
        if (docXml) {
          const map = scanDocx(docXml);
          parts.push(`--- ${att.filename} — STRUCTURAL MAP (${map.paragraphs.length} paragraphs) ---`);
          parts.push(
            "Edit by targetId with edit_attached_docx operations, e.g. {\"targetId\":\"P4\",\"action\":\"replace\",\"text\":\"…\"}. Table cells: [T1:R1:C1].",
          );
          parts.push(map.lines.join("\n"));
        }
        for (const hf of Object.keys(zip.files).filter((n) => /word\/(header|footer)\d*\.xml$/.test(n))) {
          const xml = await zip.file(hf)?.async("string");
          if (!xml) continue;
          const m = scanDocx(xml);
          if (m.lines.length) parts.push(`\n--- ${hf} (read-only) ---\n${m.lines.join("\n")}`);
        }
        if (parts.length > 2) return { ok: true, result: parts.join("\n").slice(0, 14_000) };
        if (docXml) return { ok: true, result: parts.join("\n").slice(0, 14_000) };
      } catch (err) {
        return { ok: false, error: `Could not parse ${att.filename}: ${err instanceof Error ? err.message : err}` };
      }
    }
    return this.readAttachmentSyncText(att);
  }

  private readAttachmentSyncText(att: Attachment): ToolResult {
    const CAP = 12_000;
    const body = att.text.length > CAP ? `${att.text.slice(0, CAP)}\n…[truncated — ${att.text.length} chars total]` : att.text;
    const meta = att.pageCount ? `, ${att.pageCount} ${ext(att.filename) === ".pdf" ? "pages" : "paragraphs"}` : "";
    return { ok: true, result: `--- ${att.filename} (${att.sizeBytes} bytes${meta}) ---\n${body}` };
  }

  /**
   * edit_attached_document — applies replacements/appends and writes a NEW
   * file to workspace/outputs (the user's original upload is never mutated):
   *  - .docx → surgical word/document.xml edit (styles preserved)
   *  - .pdf  → clean revised PDF rebuilt from the edited text (pdf-lib)
   *  - .txt/.md → plain rewrite
   */
  async editAttachment(
    att: Attachment,
    args: { replacements?: unknown; appendParagraphs?: string[] },
  ): Promise<ToolResult> {
    const replacements = normalizeReplacements(args.replacements);
    const appends = args.appendParagraphs ?? [];
    if (!replacements.length && !appends.length) {
      return {
        ok: false,
        error:
          'Nothing to do — the edit FAILED. Call edit_attached_document again with real edits, e.g. {"replacements":[{"find":"old","replace":"new"}]} or {"appendParagraphs":["text"]}. Do not tell the user it worked.',
      };
    }

    const e = ext(att.filename);
    const outDir = this.dirs.outputs();
    fs.mkdirSync(outDir, { recursive: true });
    const outName = `edited-${att.filename}`;
    const outPath = path.join(outDir, outName);
    const summary: string[] = [];
    let beforeText = "";
    let afterText = "";

    try {
      if (e === ".docx") {
        const JSZip = (await import("jszip")).default;
        const zip = await JSZip.loadAsync(fs.readFileSync(att.path));
        const file = zip.file("word/document.xml");
        if (!file) return { ok: false, error: `${att.filename} has no word/document.xml` };
        const docXml = await file.async("string");
        beforeText = scanDocx(docXml).lines.join("\n");

        const patched = replaceInDocxXml(docXml, replacements.map((r) => ({ find: r.find, replace: r.replace })));
        let finalXml = patched.xml;
        let appliedCount = patched.appliedCount;
        summary.push(...patched.summary);

        if (replacements.length > 0 && (appliedCount === 0 || finalXml === docXml) && !appends.length) {
          return {
            ok: false,
            error: `No matching text found in ${att.filename} — none of the ${replacements.length} replacement(s) applied; document unchanged. Read the structural map first and check exact wording.`,
          };
        }
        if (appends.length) {
          const paras = appends
            .map((t) => `<w:p><w:r><w:t xml:space="preserve">${escXml(t)}</w:t></w:r></w:p>`)
            .join("");
          if (finalXml.includes("<w:sectPr")) finalXml = finalXml.replace(/<w:sectPr/, `${paras}<w:sectPr`);
          else finalXml = finalXml.replace(/<\/w:body>/, `${paras}</w:body>`);
          appliedCount += appends.length;
          summary.push(`appended ${appends.length} paragraph${appends.length === 1 ? "" : "s"}`);
        }
        const guard = validateDocxXml(finalXml);
        if (!guard.valid) return { ok: false, error: `Edit aborted — ${guard.error}; document unchanged.` };
        zip.file("word/document.xml", finalXml);
        fs.writeFileSync(outPath, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
        afterText = scanDocx(finalXml).lines.join("\n");
      } else {
        // .pdf / .txt / .md — apply edits to the extracted text, then emit a
        // clean revised document (pdf-lib rebuild for .pdf).
        let revised = att.text;
        let textApplied = 0;
        for (const r of replacements) {
          const count = revised.split(r.find).length - 1;
          revised = revised.split(r.find).join(r.replace ?? "");
          textApplied += count;
          summary.push(`"${r.find}" → "${r.replace ?? ""}": ${count} replacement${count === 1 ? "" : "s"}`);
        }
        if (replacements.length > 0 && (textApplied === 0 || revised === att.text) && !appends.length) {
          return {
            ok: false,
            error: `No matching text found in ${att.filename} — none of the ${replacements.length} replacement(s) applied; file was not modified. Check the exact wording (whitespace/case) and retry.`,
          };
        }
        if (appends.length) {
          revised = `${revised.trimEnd()}\n\n${appends.join("\n\n")}\n`;
          summary.push(`appended ${appends.length} paragraph${appends.length === 1 ? "" : "s"}`);
        }
        beforeText = att.text;
        afterText = revised;

        if (e === ".pdf") {
          const reflowed = await reflowPdf(att.path, outPath, undefined, { extractedText: revised });
          if (reflowed.ok) {
            summary.push("rebuilt as print-ready PDF (headless Chrome)");
          } else {
          const { PDFDocument, StandardFonts } = await import("pdf-lib");
          const doc = await PDFDocument.create();
          const font = await doc.embedFont(StandardFonts.Helvetica);
          const bold = await doc.embedFont(StandardFonts.HelveticaBold);
          const MARGIN = 54, SIZE = 11, LEAD = 15, WIDTH = 612 - MARGIN * 2;
          let page = doc.addPage([612, 792]);
          let y = 792 - MARGIN;
          const wrap = (text: string): string[] => {
            const words = text.split(/\s+/).filter(Boolean);
            const lines: string[] = [];
            let line = "";
            for (const w of words) {
              const t = line ? `${line} ${w}` : w;
              if (font.widthOfTextAtSize(t, SIZE) > WIDTH && line) {
                lines.push(line);
                line = w;
              } else line = t;
            }
            if (line) lines.push(line);
            return lines;
          };
          const title = `Edited: ${att.filename}`;
          page.drawText(title, { x: MARGIN, y, size: 14, font: bold });
          y -= LEAD * 2;
          for (const para of revised.split(/\n{2,}/)) {
            const lines = para.trim() ? wrap(para.replace(/\s+/g, " ")) : [""];
            for (const line of lines) {
              if (y < MARGIN) {
                page = doc.addPage([612, 792]);
                y = 792 - MARGIN;
              }
              if (line) page.drawText(line, { x: MARGIN, y, size: SIZE, font });
              y -= LEAD;
            }
            y -= LEAD * 0.5;
          }
          fs.writeFileSync(outPath, await doc.save());
          }
        } else {
          fs.writeFileSync(outPath, revised, "utf8");
        }
      }
    } catch (err) {
      return { ok: false, error: `Edit failed for ${att.filename}: ${err instanceof Error ? err.message : err}` };
    }

    const stat = fs.statSync(outPath);
    const card: FileCard = {
      fileId: outName,
      filename: outName,
      sizeBytes: stat.size,
      downloadUrl: `/api/files/download/${encodeURIComponent(outName)}`,
      diffSummary: summary.join("; "),
      beforeText,
      afterText,
    };
    return {
      ok: true,
      result: `Wrote ${outName} (${stat.size} bytes) to workspace/outputs.\n${summary.join("\n")}\nThe edited file is now available as a download card in the chat.`,
      preview:
        e === ".docx"
          ? { kind: "docx-diff", path: outPath, beforeText, afterText }
          : { kind: "docx-diff", path: outPath, title: outName, beforeText, afterText },
      fileReady: card,
    };
  }

  private writeOutput(outName: string): { outDir: string; outPath: string } {
    const outDir = this.dirs.outputs();
    fs.mkdirSync(outDir, { recursive: true });
    return { outDir, outPath: path.join(outDir, outName) };
  }

  private fileCard(outName: string, diffSummary: string, beforeText: string, afterText: string): FileCard {
    const stat = fs.statSync(path.join(this.dirs.outputs(), outName));
    return {
      fileId: outName,
      filename: outName,
      sizeBytes: stat.size,
      downloadUrl: `/api/files/download/${encodeURIComponent(outName)}`,
      diffSummary,
      beforeText,
      afterText,
    };
  }

  /**
   * edit_attached_docx — strict paragraph-indexed operations patcher.
   * operations: [{ targetId: "P4" | "T1:R1:C1", action, text?, trackChanges? }]
   */
  async editDocx(
    att: Attachment,
    args: { operations?: DocxOperation[]; trackChanges?: boolean },
  ): Promise<ToolResult> {
    if (ext(att.filename) !== ".docx") return { ok: false, error: `${att.filename} is not a .docx` };
    const ops = Array.isArray(args.operations) ? args.operations : [];
    if (!ops.length) {
      return {
        ok: false,
        error:
          'Nothing to do — pass operations[], e.g. [{"targetId":"P4","action":"replace","text":"new text"}]. Read the document first to get the [P#] map.',
      };
    }
    try {
      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(fs.readFileSync(att.path));
      const file = zip.file("word/document.xml");
      if (!file) return { ok: false, error: `${att.filename} has no word/document.xml` };
      const docXml = await file.async("string");
      const beforeText = scanDocx(docXml).lines.join("\n");

      const globalTrack = args.trackChanges === true;
      const patched = patchDocxXml(
        docXml,
        ops.map((o) => ({
          targetId: String(o.targetId ?? ""),
          action: o.action,
          text: typeof o.text === "string" ? o.text : undefined,
          trackChanges: o.trackChanges === true || globalTrack,
        })),
      );
      if (patched.appliedCount === 0) {
        return {
          ok: false,
          error: `No target paragraphs matched; document unchanged. ${patched.errors.join("; ") || "Check targetIds against the structural map."}`,
        };
      }
      if (patched.xml === docXml) {
        return { ok: false, error: "Edit produced a byte-identical document — nothing changed." };
      }
      const guard = validateDocxXml(patched.xml);
      if (!guard.valid) return { ok: false, error: `Edit aborted — ${guard.error}; document unchanged.` };

      zip.file("word/document.xml", patched.xml);
      const outName = `edited-${att.filename}`;
      const { outPath } = this.writeOutput(outName);
      fs.writeFileSync(outPath, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
      const afterText = scanDocx(patched.xml).lines.join("\n");
      const diffSummary = patched.summary.join("; ") + (patched.errors.length ? ` (skipped: ${patched.errors.join("; ")})` : "");
      return {
        ok: true,
        result: `Wrote ${outName} — ${patched.appliedCount} operation${patched.appliedCount === 1 ? "" : "s"} applied${patched.errors.length ? `, ${patched.errors.length} skipped` : ""}.\n${patched.summary.join("\n")}`,
        preview: { kind: "docx-diff", path: outPath, beforeText, afterText },
        fileReady: this.fileCard(outName, diffSummary, beforeText, afterText),
      };
    } catch (err) {
      return { ok: false, error: `Edit failed for ${att.filename}: ${err instanceof Error ? err.message : err}` };
    }
  }

  /**
   * edit_attached_pdf — 2-track editing:
   *   Track A structural: fillFormFields / stamp / appendPages / deletePages / reorderPages
   *   Track B reflow: html rewrite rendered in headless Chrome
   */
  async editPdf(
    att: Attachment,
    args: {
      action?: string;
      fillFormFields?: Record<string, string>;
      stamp?: { text: string; pages?: number[]; opacity?: number };
      appendPages?: number;
      deletePages?: number[];
      reorderPages?: number[];
      html?: string;
    },
  ): Promise<ToolResult> {
    if (ext(att.filename) !== ".pdf") return { ok: false, error: `${att.filename} is not a .pdf` };
    const outName = `edited-${att.filename}`;
    const { outPath } = this.writeOutput(outName);

    const structural: PdfStructuralOps = {};
    if (args.fillFormFields && typeof args.fillFormFields === "object") structural.fillFormFields = args.fillFormFields;
    if (args.stamp && typeof args.stamp.text === "string") structural.stamp = args.stamp;
    if (typeof args.appendPages === "number") structural.appendPages = args.appendPages;
    if (Array.isArray(args.deletePages)) structural.deletePages = args.deletePages.map(Number);
    if (Array.isArray(args.reorderPages)) structural.reorderPages = args.reorderPages.map(Number);
    const hasStructural = Object.keys(structural).length > 0;
    const wantsReflow = typeof args.html === "string" && args.html.trim().length > 0;

    if (!hasStructural && !wantsReflow) {
      return {
        ok: false,
        error:
          'Nothing to do — pass structural ops (fillFormFields/stamp/appendPages/deletePages/reorderPages) for in-place vector-preserving edits, or "html" for a clean reflow rewrite.',
      };
    }

    try {
      const extraction = await extractPdfText(att.path);
      const beforeText = extraction.text.slice(0, 12_000);

      if (wantsReflow) {
        if (extraction.scannedOnly && extraction.text.trim().length < 40) {
          return {
            ok: false,
            error:
              "This PDF appears to be scanned/image-only — no extractable text to reflow. A vision-capable model is required to read it; refusing to produce a blank PDF.",
          };
        }
        const res = await reflowPdf(att.path, outPath, args.html, { extractedText: extraction.text });
        if (!res.ok) return { ok: false, error: res.error ?? "reflow failed" };
        const after = await extractPdfText(outPath).catch(() => ({ text: "", pageCount: 0, scannedOnly: false }));
        const diffSummary = "Reflow rewrite: original text extracted, layout rebuilt as print-ready HTML → crisp PDF";
        return {
          ok: true,
          result: `Wrote ${outName} — reflowed via headless Chrome (${extraction.pageCount} source pages). Original vectors/text were re-set as clean print HTML.`,
          preview: { kind: "pdf-diff", path: outPath, beforeText, afterText: after.text.slice(0, 12_000) },
          fileReady: {
            ...this.fileCard(outName, diffSummary, beforeText, after.text.slice(0, 12_000)),
            mode: "reflow",
            beforeUrl: `/api/files/preview/${encodeURIComponent(path.basename(att.path))}`,
            afterUrl: `/api/files/preview/${encodeURIComponent(outName)}`,
          } as FileCard,
        };
      }

      const res = await editPdfStructural(att.path, outPath, structural);
      if (!res.ok) return { ok: false, error: res.error ?? "structural edit failed" };
      const after = await extractPdfText(outPath).catch(() => ({ text: beforeText, pageCount: 0, scannedOnly: false }));
      const diffSummary = res.summary.join("; ");
      return {
        ok: true,
        result: `Wrote ${outName} — ${diffSummary}. Original vector layout preserved.`,
        preview: { kind: "pdf-diff", path: outPath, beforeText, afterText: after.text.slice(0, 12_000) },
        fileReady: {
          ...this.fileCard(outName, diffSummary, beforeText, after.text.slice(0, 12_000)),
          mode: "structural",
          beforeUrl: `/api/files/preview/${encodeURIComponent(path.basename(att.path))}`,
          afterUrl: `/api/files/preview/${encodeURIComponent(outName)}`,
        } as FileCard,
      };
    } catch (err) {
      return { ok: false, error: `PDF edit failed for ${att.filename}: ${err instanceof Error ? err.message : err}` };
    }
  }

  /** create_docx_from_spec — from-scratch styled .docx via the `docx` package. */
  async createDocx(args: { filename?: string; spec: DocxSpec }): Promise<ToolResult> {
    const spec = args.spec ?? {};
    if (!spec.title && !(spec.sections ?? []).length) {
      return { ok: false, error: "Nothing to render — pass spec.title and/or spec.sections[]" };
    }
    try {
      const buf = await createDocxFromSpec(spec);
      const baseName = safeName(args.filename || `${spec.title ?? "document"}.docx`);
      const outName = baseName.toLowerCase().endsWith(".docx") ? baseName : `${baseName}.docx`;
      const { outPath } = this.writeOutput(outName);
      fs.writeFileSync(outPath, buf);
      const afterText = [spec.title ?? "", ...(spec.sections ?? []).flatMap((s) => [s.heading ?? "", ...(s.paragraphs ?? [])])]
        .filter(Boolean)
        .join("\n");
      const diffSummary = `created from spec — ${(spec.sections ?? []).length} section${(spec.sections ?? []).length === 1 ? "" : "s"}`;
      return {
        ok: true,
        result: `Created ${outName} (${buf.length} bytes) — styled headings, paragraphs, bullets and tables. Download card attached.`,
        preview: { kind: "docx-diff", path: outPath, title: outName, beforeText: "", afterText },
        fileReady: this.fileCard(outName, diffSummary, "", afterText),
      };
    } catch (err) {
      return { ok: false, error: `create_docx_from_spec failed: ${err instanceof Error ? err.message : err}` };
    }
  }
}
