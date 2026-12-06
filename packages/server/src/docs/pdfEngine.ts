/**
 * pdfEngine.ts — 2-track PDF editing.
 *
 * Track A (structural): pdf-lib operations that preserve original vectors —
 *   form filling, stamps/watermarks, page append/delete/reorder.
 * Track B (reflow): for paragraph rewrites — extract text, let the LLM produce
 *   clean print-ready HTML+CSS, render to crisp PDF in headless Chrome via
 *   playwright-core (system Chrome, no bundled browser download).
 */
import fs from "node:fs";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { PDFParse } from "pdf-parse";

export interface PdfTextExtraction {
  text: string;
  pageCount: number;
  /** True when the document carries almost no extractable text (scanned/images). */
  scannedOnly: boolean;
}

export async function extractPdfText(absPath: string): Promise<PdfTextExtraction> {
  const parser = new PDFParse({ data: new Uint8Array(fs.readFileSync(absPath)) });
  try {
    const res = await parser.getText();
    const text = res.text ?? "";
    const pageCount = res.total ?? 0;
    const density = pageCount > 0 ? text.replace(/\s+/g, "").length / pageCount : 0;
    return { text, pageCount, scannedOnly: density < 20 };
  } finally {
    await parser.destroy();
  }
}

// ---------------------------------------------------------------------------
// Track A — structural edits
// ---------------------------------------------------------------------------

export interface PdfStructuralOps {
  fillFormFields?: Record<string, string>;
  stamp?: { text: string; pages?: number[]; opacity?: number };
  appendPages?: number;
  deletePages?: number[]; // 1-based page numbers
  reorderPages?: number[]; // 1-based full permutation
}

export async function editPdfStructural(
  inputPath: string,
  outputPath: string,
  ops: PdfStructuralOps,
): Promise<{ ok: boolean; summary: string[]; error?: string }> {
  const summary: string[] = [];
  try {
    const src = await PDFDocument.load(fs.readFileSync(inputPath), { ignoreEncryption: true });
    let doc: PDFDocument = src;

    // page operations first: build a fresh doc with reordered/kept pages
    const total = src.getPageCount();
    let order: number[] = Array.from({ length: total }, (_, i) => i + 1);

    if (ops.reorderPages?.length) {
      const perm = ops.reorderPages;
      const valid = perm.length === total && new Set(perm).size === total && perm.every((p) => p >= 1 && p <= total);
      if (!valid) {
        return { ok: false, summary, error: `reorderPages must be a permutation of 1..${total} (got ${perm.join(",")})` };
      }
      order = [...perm];
      summary.push(`reordered pages → ${perm.join(",")}`);
    }
    if (ops.deletePages?.length) {
      const del = new Set(ops.deletePages.filter((p) => p >= 1 && p <= total));
      if (!del.size) return { ok: false, summary, error: `deletePages out of range (document has ${total} pages)` };
      order = order.filter((p) => !del.has(p));
      summary.push(`deleted page${del.size === 1 ? "" : "s"} ${[...del].sort((a, b) => a - b).join(",")}`);
    }

    if (ops.reorderPages?.length || ops.deletePages?.length) {
      const fresh = await PDFDocument.create();
      const pages = await fresh.copyPages(src, order.map((p) => p - 1));
      for (const pg of pages) fresh.addPage(pg);
      doc = fresh;
    }

    if (ops.appendPages && ops.appendPages > 0) {
      const ref = doc.getPage(0);
      const { width, height } = ref ? ref.getSize() : { width: 612, height: 792 };
      for (let i = 0; i < Math.min(ops.appendPages, 50); i++) doc.addPage([width, height]);
      summary.push(`appended ${ops.appendPages} blank page${ops.appendPages === 1 ? "" : "s"}`);
    }

    if (ops.fillFormFields && Object.keys(ops.fillFormFields).length) {
      let filled = 0;
      try {
        const form = doc.getForm();
        for (const [name, value] of Object.entries(ops.fillFormFields)) {
          try {
            form.getTextField(name).setText(String(value));
            filled++;
          } catch {
            try {
              form.getCheckBox(name).check();
              filled++;
            } catch {
              summary.push(`form field "${name}" not found — skipped`);
            }
          }
        }
        if (filled) {
          try {
            doc.getForm().flatten();
          } catch {
            /* flatten best-effort */
          }
          summary.push(`filled ${filled} form field${filled === 1 ? "" : "s"}`);
        }
      } catch {
        return { ok: false, summary, error: "This PDF has no fillable AcroForm fields" };
      }
    }

    if (ops.stamp?.text) {
      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      const stampText = ops.stamp.text.slice(0, 120);
      const opacity = typeof ops.stamp.opacity === "number" ? Math.min(Math.max(ops.stamp.opacity, 0.05), 1) : 0.18;
      const targets = ops.stamp.pages?.length
        ? ops.stamp.pages.filter((p) => p >= 1 && p <= doc.getPageCount())
        : doc.getPages().map((_, i) => i + 1);
      for (const p of targets) {
        const page = doc.getPage(p - 1);
        const { width, height } = page.getSize();
        const size = Math.min(width / stampText.length + 18, 72);
        const tw = font.widthOfTextAtSize(stampText, size);
        page.drawText(stampText, {
          x: (width - tw) / 2,
          y: height / 2,
          size,
          font,
          color: rgb(0.75, 0.1, 0.1),
          opacity,
          rotate: degrees(-35),
        });
      }
      summary.push(`stamped "${stampText}" on ${targets.length} page${targets.length === 1 ? "" : "s"}`);
    }

    if (!summary.length) return { ok: false, summary, error: "No structural operations requested" };
    fs.writeFileSync(outputPath, await doc.save());
    return { ok: true, summary };
  } catch (err) {
    return { ok: false, summary, error: `PDF structural edit failed: ${err instanceof Error ? err.message : err}` };
  }
}

// ---------------------------------------------------------------------------
// Track B — reflow via headless Chrome
// ---------------------------------------------------------------------------

export const PRINT_CSS_WRAPPER = (inner: string) => `<!doctype html>
<html><head><meta charset="utf-8">
<style>
@page { size: Letter; margin: 0.75in; }
html, body { margin: 0; padding: 0; }
body { font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; font-size: 11pt; line-height: 1.45; color: #111; }
h1 { font-size: 18pt; margin: 0 0 12pt; } h2 { font-size: 14pt; margin: 14pt 0 6pt; } h3 { font-size: 12pt; margin: 10pt 0 4pt; }
p { margin: 0 0 8pt; } ul, ol { margin: 0 0 8pt 18pt; padding: 0; } li { margin: 0 0 3pt; }
table { border-collapse: collapse; width: 100%; margin: 0 0 10pt; }
td, th { border: 0.5pt solid #999; padding: 4pt 6pt; text-align: left; font-size: 10pt; }
</style></head><body>${inner}</body></html>`;

/** Render print-ready HTML to a crisp PDF using the system Chrome binary. */
export async function renderHtmlToPdf(html: string, outputPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      await page.pdf({
        path: outputPath,
        format: "Letter",
        printBackground: true,
        preferCSSPageSize: true,
      });
    } finally {
      await browser.close();
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `Headless-Chrome PDF render failed: ${err instanceof Error ? err.message : err} — is Google Chrome installed?`,
    };
  }
}

/**
 * Full Track-B reflow: the caller (tool layer) supplies LLM-generated semantic
 * HTML (inner body markup). If none is supplied we build a faithful plaintext
 * reflow from the extraction as a baseline.
 */
export async function reflowPdf(
  inputPath: string,
  outputPath: string,
  html: string | undefined,
  opts: { extractedText?: string } = {},
): Promise<{ ok: boolean; summary: string[]; error?: string; scannedOnly?: boolean }> {
  let bodyHtml = html;
  if (!bodyHtml) {
    const text = opts.extractedText ?? (await extractPdfText(inputPath)).text;
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    bodyHtml = text
      .split(/\n{2,}/)
      .map((p) => `<p>${esc(p.replace(/\s+/g, " ").trim())}</p>`)
      .join("\n");
  }
  const full = /<html[\s>]/i.test(bodyHtml) ? bodyHtml : PRINT_CSS_WRAPPER(bodyHtml);
  const rendered = await renderHtmlToPdf(full, outputPath);
  if (!rendered.ok) return { ok: false, summary: [], error: rendered.error };
  return { ok: true, summary: ["rebuilt PDF via print-ready HTML → headless Chrome"] };
}
