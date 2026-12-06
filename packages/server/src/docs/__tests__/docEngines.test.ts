import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import {
  scanDocx,
  patchDocxXml,
  replaceInDocxXml,
  validateDocxXml,
  rewriteParagraph,
  createDocxFromSpec,
} from "../docxEngine.js";
import { editPdfStructural, extractPdfText, reflowPdf } from "../pdfEngine.js";
import { PDFDocument, StandardFonts } from "pdf-lib";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Real-world-style document.xml: fragmented runs (spellcheck splits), styles,
 *  a heading, and a table — mirrors what Word actually produces. */
const FRAGMENTED_DOC = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>Quarterly Report</w:t></w:r></w:p>
<w:p><w:pPr><w:jc w:val="both"/><w:spacing w:after="160"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">The total revenue was </w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr><w:t>$45,2</w:t></w:r><w:proofErr w:type="spellEnd"/><w:r><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr><w:t>00 in Q3.</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Confidential — internal use only.</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Sales</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12000</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:r><w:t>Final paragraph here.</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>
</w:body>
</w:document>`;

async function makeDocx(dir: string, name = "test.docx"): Promise<string> {
  const zip = new JSZip();
  zip.file("word/document.xml", FRAGMENTED_DOC);
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`);
  const p = path.join(dir, name);
  fs.writeFileSync(p, await zip.generateAsync({ type: "nodebuffer" }));
  return p;
}

async function makePdf(dir: string, name = "test.pdf", lines = ["Hello PDF world", "Second line of text content here"]): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  lines.forEach((l, i) => page.drawText(l, { x: 54, y: 720 - i * 20, size: 12, font }));
  const p = path.join(dir, name);
  fs.writeFileSync(p, await doc.save());
  return p;
}

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doceng-"));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Structural scanner
// ---------------------------------------------------------------------------

describe("scanDocx structural map", () => {
  it("indexes paragraphs in order with P# ids and style hints", () => {
    const map = scanDocx(FRAGMENTED_DOC);
    expect(map.paragraphs.length).toBeGreaterThanOrEqual(7);
    const p1 = map.paragraphs[0];
    expect(p1.pid).toBe("P1");
    expect(p1.style).toBe("Heading1");
    expect(p1.text).toBe("Quarterly Report");
  });

  it("merges fragmented runs into coherent paragraph text", () => {
    const map = scanDocx(FRAGMENTED_DOC);
    const p2 = map.paragraphs[1];
    expect(p2.text).toBe("The total revenue was $45,200 in Q3.");
  });

  it("locates table cell paragraphs with T:R:C coordinates", () => {
    const map = scanDocx(FRAGMENTED_DOC);
    const north = map.paragraphs.find((p) => p.text === "North");
    expect(north?.cellId).toBe("T1:R2:C1");
    const salesHdr = map.paragraphs.find((p) => p.text === "Sales");
    expect(salesHdr?.cellId).toBe("T1:R1:C2");
    expect(map.lines.some((l) => l.includes("[P") && l.includes("T1:R2:C1"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Run-preserving replacement (spec test 1)
// ---------------------------------------------------------------------------

describe("patchDocxXml run-preserving writer", () => {
  it("preserves <w:pPr> and primary <w:rPr> when replacing fragmented text", () => {
    const map = scanDocx(FRAGMENTED_DOC);
    const p2 = map.paragraphs[1];
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: p2.pid, action: "replace", text: "Revenue hit $51,000 in Q3." }]);
    expect(res.appliedCount).toBe(1);
    // paragraph properties survive verbatim
    expect(res.xml).toContain('<w:jc w:val="both"/>');
    expect(res.xml).toContain('<w:spacing w:after="160"/>');
    // primary run font/size survive
    expect(res.xml).toContain('<w:rFonts w:ascii="Calibri"/>');
    expect(res.xml).toContain('<w:sz w:val="22"/>');
    // fragmented runs collapsed: single clean text node, spellcheck noise gone in that paragraph
    expect(res.xml).toContain("Revenue hit $51,000 in Q3.");
    expect(validateDocxXml(res.xml).valid).toBe(true);
    // heading paragraph untouched byte-for-byte
    expect(res.xml).toContain('<w:pStyle w:val="Heading1"/>');
  });

  it("insert_after clones the template paragraph styling", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: "P1", action: "insert_after", text: "Subtitle line" }]);
    expect(res.appliedCount).toBe(1);
    expect(res.xml.indexOf("Subtitle line")).toBeGreaterThan(res.xml.indexOf("Quarterly Report"));
    expect(res.xml).toContain("Subtitle line");
    // inherits heading style of template P1
    const sub = res.xml.slice(res.xml.indexOf("Subtitle line") - 400, res.xml.indexOf("Subtitle line"));
    expect(sub).toContain('w:val="Heading1"');
  });

  it("delete removes the paragraph element entirely", () => {
    const before = scanDocx(FRAGMENTED_DOC).paragraphs.length;
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: "P3", action: "delete" }]);
    expect(res.xml).not.toContain("Confidential");
    expect(scanDocx(res.xml).paragraphs.length).toBe(before - 1);
  });

  it("targets table cells by T:R:C address", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: "T1:R2:C2", action: "replace", text: "15500" }]);
    expect(res.appliedCount).toBe(1);
    expect(res.xml).toContain("15500");
    expect(res.xml).not.toContain(">12000<");
  });

  it("back-to-front application keeps offsets valid for multi-op patches", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [
      { targetId: "P1", action: "replace", text: "Annual Report" },
      { targetId: "P5", action: "replace", text: "Region X" },
    ]);
    expect(res.appliedCount).toBe(2);
    expect(res.xml).toContain("Annual Report");
    const map = scanDocx(res.xml);
    expect(map.paragraphs.some((p) => p.text === "Region X")).toBe(true);
    expect(validateDocxXml(res.xml).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Tracked changes (spec test 2)
// ---------------------------------------------------------------------------

describe("trackChanges markup", () => {
  it("emits valid <w:ins> and <w:del> with author and ISO date", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [
      { targetId: "P2", action: "replace", text: "New revenue text.", trackChanges: true },
    ]);
    expect(res.xml).toMatch(/<w:ins w:id="\d+" w:author="LocalCrew" w:date="\d{4}-\d{2}-\d{2}T/);
    expect(res.xml).toMatch(/<w:del w:id="\d+" w:author="LocalCrew" w:date="\d{4}-\d{2}-\d{2}T/);
    expect(res.xml).toContain("<w:delText");
    expect(res.xml).toContain("New revenue text.");
    expect(validateDocxXml(res.xml).valid).toBe(true);
  });

  it("delete with trackChanges keeps the text as struck-through content", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: "P3", action: "delete", trackChanges: true }]);
    expect(res.xml).toContain("<w:del");
    expect(res.xml).toContain("Confidential");
    expect(validateDocxXml(res.xml).valid).toBe(true);
  });

  it("rewriteParagraph without tracking collapses to a single clean run", () => {
    const map = scanDocx(FRAGMENTED_DOC);
    const p2 = map.paragraphs[1];
    const pXml = FRAGMENTED_DOC.slice(p2.start, p2.end);
    const out = rewriteParagraph(pXml, "Simple replacement", false);
    const wtCount = (out.match(/<w:t[ >]/g) ?? []).length;
    expect(wtCount).toBe(1);
    expect(out).not.toContain("proofErr");
  });
});

// ---------------------------------------------------------------------------
// 4. replaceInDocxXml + zero-match guard (spec test 3)
// ---------------------------------------------------------------------------

describe("replaceInDocxXml fragmented-run find/replace", () => {
  it("finds text split across runs and replaces it", () => {
    const res = replaceInDocxXml(FRAGMENTED_DOC, [{ find: "$45,200", replace: "$51,000" }]);
    expect(res.appliedCount).toBe(1);
    expect(res.xml).toContain("$51,000");
  });

  it("zero matches report errors and zero appliedCount", () => {
    const res = replaceInDocxXml(FRAGMENTED_DOC, [{ find: "text that does not exist anywhere", replace: "x" }]);
    expect(res.appliedCount).toBe(0);
    expect(res.errors.length).toBe(1);
  });

  it("unknown targetId produces an error, not a crash", () => {
    const res = patchDocxXml(FRAGMENTED_DOC, [{ targetId: "P999", action: "replace", text: "x" }]);
    expect(res.appliedCount).toBe(0);
    expect(res.errors[0]).toContain("P999");
  });
});

// ---------------------------------------------------------------------------
// 5. AttachmentStore integration — no-op guard + file_ready (spec test 3/4)
// ---------------------------------------------------------------------------

describe("AttachmentStore docx engine integration", () => {
  it("zero-match edit returns ok:false with no fileReady card", async () => {
    const { AttachmentStore } = await import("../../attachments.js");
    const store = new AttachmentStore({
      uploads: () => path.join(tmp, "uploads"),
      outputs: () => path.join(tmp, "outputs"),
    });
    const docxPath = await makeDocx(tmp);
    const buf = fs.readFileSync(docxPath);
    const att = await store.save(buf, "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const res = await store.editDocx(att, {
      operations: [{ targetId: "P999", action: "replace", text: "nope" }],
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("No target paragraphs matched");
    expect(res.fileReady).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, "outputs", "edited-report.docx"))).toBe(false);
  });

  it("valid operation edit writes edited file + fileReady + indexed diff text", async () => {
    const { AttachmentStore } = await import("../../attachments.js");
    const store = new AttachmentStore({
      uploads: () => path.join(tmp, "up2"),
      outputs: () => path.join(tmp, "out2"),
    });
    const buf = fs.readFileSync(await makeDocx(tmp, "r2.docx"));
    const att = await store.save(buf, "r2.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const res = await store.editDocx(att, {
      operations: [{ targetId: "P1", action: "replace", text: "Annual Report 2026" }],
    });
    expect(res.ok).toBe(true);
    expect(res.fileReady?.filename).toBe("edited-r2.docx");
    expect(res.fileReady?.beforeText).toContain("[P1");
    expect(res.fileReady?.afterText).toContain("Annual Report 2026");
    // output is a valid docx zip with parseable xml
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(tmp, "out2", "edited-r2.docx")));
    const xml = await zip.file("word/document.xml")?.async("string");
    expect(xml).toContain("Annual Report 2026");
    expect(validateDocxXml(xml!).valid).toBe(true);
  });

  it("readAttachmentStructured returns the indexed map for docx", async () => {
    const { AttachmentStore } = await import("../../attachments.js");
    const store = new AttachmentStore({
      uploads: () => path.join(tmp, "up3"),
      outputs: () => path.join(tmp, "out3"),
    });
    const buf = fs.readFileSync(await makeDocx(tmp, "r3.docx"));
    const att = await store.save(buf, "r3.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const res = await store.readAttachmentStructured(att);
    expect(res.ok).toBe(true);
    expect(res.result).toContain("STRUCTURAL MAP");
    expect(res.result).toContain("[P1");
    expect(res.result).toContain("T1:R2:C1");
    expect(res.result).toContain("The total revenue was $45,200 in Q3.");
  });

  it("createDocx renders a valid styled docx from spec", async () => {
    const { AttachmentStore } = await import("../../attachments.js");
    const store = new AttachmentStore({
      uploads: () => path.join(tmp, "up4"),
      outputs: () => path.join(tmp, "out4"),
    });
    const res = await store.createDocx({
      filename: "spec-output.docx",
      spec: {
        title: "Weekly Ops Report",
        sections: [
          { heading: "Summary", headingLevel: 1, paragraphs: ["All systems nominal."] },
          { heading: "Risks", headingLevel: 2, bullets: ["budget", "timeline"] },
          { heading: "Data", table: { headers: ["KPI", "Value"], rows: [["uptime", "99.9%"]] } },
        ],
      },
    });
    expect(res.ok).toBe(true);
    const out = path.join(tmp, "out4", "spec-output.docx");
    expect(fs.existsSync(out)).toBe(true);
    const zip = await JSZip.loadAsync(fs.readFileSync(out));
    const xml = await zip.file("word/document.xml")?.async("string");
    expect(xml).toContain("Weekly Ops Report");
    expect(xml).toContain("99.9%");
    expect(validateDocxXml(xml!).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. PDF Track A — structural (spec test 5)
// ---------------------------------------------------------------------------

describe("pdfEngine Track A structural edits", () => {
  it("stamp/watermark preserves original text and produces valid PDF", async () => {
    const src = await makePdf(tmp, "stamp-src.pdf");
    const out = path.join(tmp, "stamp-out.pdf");
    const res = await editPdfStructural(src, out, { stamp: { text: "DRAFT" } });
    expect(res.ok).toBe(true);
    const ext = await extractPdfText(out);
    expect(ext.text).toContain("Hello PDF world");
    expect(ext.text).toContain("DRAFT");
  });

  it("deletePages removes the requested page", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const label of ["page one alpha", "page two beta", "page three gamma"]) {
      const pg = doc.addPage([612, 792]);
      pg.drawText(label, { x: 54, y: 720, size: 12, font });
    }
    const src = path.join(tmp, "three.pdf");
    fs.writeFileSync(src, await doc.save());
    const out = path.join(tmp, "two.pdf");
    const res = await editPdfStructural(src, out, { deletePages: [2] });
    expect(res.ok).toBe(true);
    const ext = await extractPdfText(out);
    expect(ext.pageCount).toBe(2);
    expect(ext.text).not.toContain("beta");
    expect(ext.text).toContain("gamma");
  });

  it("reorderPages rejects non-permutations", async () => {
    const src = await makePdf(tmp, "perm.pdf");
    const res = await editPdfStructural(src, path.join(tmp, "perm-out.pdf"), { reorderPages: [1, 1] });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("permutation");
  });

  it("appendPages adds blank pages", async () => {
    const src = await makePdf(tmp, "app.pdf");
    const out = path.join(tmp, "app-out.pdf");
    const res = await editPdfStructural(src, out, { appendPages: 2 });
    expect(res.ok).toBe(true);
    const ext = await extractPdfText(out);
    expect(ext.pageCount).toBe(3);
  });

  it("fill form fields on a real AcroForm pdf", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("Name:", { x: 54, y: 720, size: 12, font });
    const form = doc.getForm();
    const field = form.createTextField("customerName");
    field.addToPage(page, { x: 110, y: 712, width: 200, height: 18 });
    const src = path.join(tmp, "form.pdf");
    fs.writeFileSync(src, await doc.save());
    const out = path.join(tmp, "form-out.pdf");
    const res = await editPdfStructural(src, out, { fillFormFields: { customerName: "Ada Lovelace" } });
    expect(res.ok).toBe(true);
    const check = await PDFDocument.load(fs.readFileSync(out));
    expect(check.getPageCount()).toBe(1);
  });

  it("no operations requested → ok:false", async () => {
    const src = await makePdf(tmp, "noop.pdf");
    const res = await editPdfStructural(src, path.join(tmp, "noop-out.pdf"), {});
    expect(res.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. PDF Track B — reflow (spec test 5)
// ---------------------------------------------------------------------------

describe("pdfEngine Track B reflow", () => {
  it("renders print-ready HTML to a valid readable PDF via headless Chrome", async () => {
    const src = await makePdf(tmp, "reflow-src.pdf");
    const out = path.join(tmp, "reflow-out.pdf");
    const res = await reflowPdf(src, out, "<h1>Invoice #1024</h1><p>Total due: <b>$1,250.00</b></p><ul><li>Consulting</li></ul>");
    expect(res.ok).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
    const head = fs.readFileSync(out).subarray(0, 5).toString();
    expect(head).toBe("%PDF-");
    const ext = await extractPdfText(out);
    expect(ext.text).toContain("Invoice #1024");
    expect(ext.text).toContain("1,250.00");
  }, 30_000);

  it("scanned/image-only detection flags near-zero text density", async () => {
    // a PDF page with no text at all simulates a scan
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const src = path.join(tmp, "scan.pdf");
    fs.writeFileSync(src, await doc.save());
    const ext = await extractPdfText(src);
    expect(ext.scannedOnly).toBe(true);
  });

  it("scanned pdf reflow via store returns a clear error, not a blank pdf", async () => {
    const { AttachmentStore } = await import("../../attachments.js");
    const store = new AttachmentStore({
      uploads: () => path.join(tmp, "up5"),
      outputs: () => path.join(tmp, "out5"),
    });
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const scanPath = path.join(tmp, "scan2.pdf");
    fs.writeFileSync(scanPath, await doc.save());
    const att = await store.save(fs.readFileSync(scanPath), "scan2.pdf", "application/pdf");
    const res = await store.editPdf(att, { html: "<p>rewritten</p>" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("scanned");
  });
});

// ---------------------------------------------------------------------------
// 8. Cloud-brain tool gating (spec test 4)
// ---------------------------------------------------------------------------

describe("cloud-brain security boundary", () => {
  const specsFor = async () => {
    const { builtinSpecs } = await import("../../tools/registry.js");
    return builtinSpecs({
      mac: null as never,
      web: null as never,
      macEnabled: () => true,
      webEnabled: () => true,
      attachments: { forSession: () => [] } as never,
    });
  };

  it("attachment tools are available to cloud brains; disk tools are stripped", async () => {
    const reg = await specsFor();
    const cloudCtx = { localBrain: false, sessionId: "s1" };
    const names = reg.filter((t) => !(t.requiresLocalBrain && !cloudCtx.localBrain) && (t.enabled?.(cloudCtx as never) ?? true)).map((t) => t.name);
    expect(names).not.toContain("read_word_doc");
    expect(names).not.toContain("edit_word_doc");
    expect(names).not.toContain("read_local_file");
    // create_docx_from_spec has no attachment gate
    expect(names).toContain("create_docx_from_spec");
  });

  it("every attachment-facing edit tool is requiresLocalBrain:false", async () => {
    const reg = await specsFor();
    for (const name of ["read_attached_document", "edit_attached_document", "edit_attached_docx", "edit_attached_pdf", "create_docx_from_spec"]) {
      const spec = reg.find((t) => t.name === name);
      expect(spec, name).toBeDefined();
      expect(spec!.requiresLocalBrain, name).toBe(false);
    }
    for (const name of ["read_word_doc", "edit_word_doc"]) {
      expect(reg.find((t) => t.name === name)!.requiresLocalBrain, name).toBe(true);
    }
  });
});
