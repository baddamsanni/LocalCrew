/**
 * docxEngine.ts — paragraph-indexed structural map + run-preserving surgical
 * patcher for .docx files.
 *
 * Design notes:
 *  - Patching is byte-span surgery on word/document.xml, NOT a parse/serialize
 *    round-trip. Everything outside the edited paragraph is preserved exactly
 *    (styles, fonts, numbering, images, mc:AlternateContent, rsid noise).
 *  - Structure is indexed by a tokenizing scanner that walks <w:p>/<w:tbl>/
 *    <w:tr>/<w:tc> tags with a stack, so nested tables and fragmented runs are
 *    handled positionally rather than by naive regex.
 *  - fast-xml-parser is used for well-formedness validation of patched output
 *    (integrity guard); the `docx` package is used for from-scratch generation.
 */
import { XMLValidator } from "fast-xml-parser";

export const escXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
export const unescXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// ---------------------------------------------------------------------------
// Structural scanner
// ---------------------------------------------------------------------------

export interface DocxParagraph {
  /** Global paragraph index: P1, P2, … in document order. */
  pid: string;
  /** When inside a table cell: T1:R2:C1 coordinates. */
  cellId?: string;
  /** Heading/list style hint from <w:pStyle w:val="…">. */
  style?: string;
  /** Concatenated visible text of all runs. */
  text: string;
  /** Byte span of the whole <w:p>…</w:p> element in document.xml. */
  start: number;
  end: number;
}

export interface DocxMap {
  paragraphs: DocxParagraph[];
  /** Human/LLM-readable numbered map lines. */
  lines: string[];
}

interface Tok {
  tag: "p" | "tbl" | "tr" | "tc";
  open: boolean;
  pos: number;
  end: number;
}

/** Tokenize all structure tags with byte positions, then walk with a stack. */
export function scanDocx(docXml: string): DocxMap {
  const toks: Tok[] = [];
  const re = /<w:(p|tbl|tr|tc)\b[^>]*?>|<\/w:(p|tbl|tr|tc)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(docXml))) {
    const open = !m[0].startsWith("</");
    const tag = (m[1] ?? m[2]) as Tok["tag"];
    // skip self-closing tags (<w:tc/> etc.) — they carry no content
    if (open && m[0].endsWith("/>")) continue;
    toks.push({ tag, open, pos: m.index, end: m.index + m[0].length });
  }

  const paragraphs: DocxParagraph[] = [];
  const tblStack: number[] = [];
  let tblCount = 0;
  let rowIdx = 0;
  let cellIdx = 0;
  let curTbl = 0;
  let pCount = 0;

  const cellId = () => (curTbl > 0 ? `T${curTbl}:R${rowIdx}:C${cellIdx}` : undefined);

  for (const t of toks) {
    if (t.tag === "tbl" && t.open) {
      tblCount++;
      tblStack.push(tblCount);
      curTbl = tblCount;
      rowIdx = 0;
      cellIdx = 0;
    } else if (t.tag === "tbl" && !t.open) {
      tblStack.pop();
      curTbl = tblStack[tblStack.length - 1] ?? 0;
      rowIdx = 0; // conservative: row numbering restarts; cells remain addressable by pid
    } else if (t.tag === "tr" && t.open) {
      rowIdx++;
      cellIdx = 0;
    } else if (t.tag === "tc" && t.open) {
      cellIdx++;
    } else if (t.tag === "p" && t.open) {
      // find the matching close — paragraphs cannot nest in OOXML
      const closeIdx = toks.findIndex((x) => x.tag === "p" && !x.open && x.pos > t.pos);
      if (closeIdx === -1) continue;
      const end = toks[closeIdx].end;
      const xml = docXml.slice(t.pos, end);
      const runs = [...xml.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)];
      const text = runs.map((r) => unescXml(r[1])).join("");
      const styleM = xml.match(/<w:pStyle\s+w:val="([^"]+)"/);
      pCount++;
      paragraphs.push({
        pid: `P${pCount}`,
        cellId: cellId(),
        style: styleM?.[1],
        text,
        start: t.pos,
        end,
      });
    }
  }

  const lines = paragraphs.map((p) => {
    const where = p.cellId ? `${p.cellId}` : "";
    const style = p.style ? ` | ${p.style}` : "";
    const loc = where ? ` | ${where}${style}` : style;
    const text = p.text.length > 300 ? `${p.text.slice(0, 300)}…` : p.text;
    return `[${p.pid}${loc}] ${text}`;
  });
  return { paragraphs, lines };
}

// ---------------------------------------------------------------------------
// Run-preserving paragraph rewrite
// ---------------------------------------------------------------------------

/** Extract the first <w:rPr>…</w:rPr> run properties block inside a paragraph. */
function firstRunProps(pXml: string): string {
  const m = pXml.match(/<w:r\b[^>]*>\s*<w:rPr>[\s\S]*?<\/w:rPr>/);
  if (!m) return "";
  const rpr = m[0].match(/<w:rPr>[\s\S]*?<\/w:rPr>/);
  return rpr ? rpr[0] : "";
}

/** Extract <w:pPr>…</w:pPr> paragraph properties (alignment/spacing/style). */
function paraProps(pXml: string): string {
  const m = pXml.match(/<w:pPr>[\s\S]*?<\/w:pPr>/);
  return m ? m[0] : "";
}

const paraOpenTag = (pXml: string) => pXml.match(/^<w:p\b[^>]*>/)?.[0] ?? "<w:p>";

let changeId = 1_000;

function trackedWrap(kind: "ins" | "del", inner: string): string {
  const id = changeId++;
  const date = new Date().toISOString();
  return `<w:${kind} w:id="${id}" w:author="LocalCrew" w:date="${date}">${inner}</w:${kind}>`;
}

function styledRun(text: string, rPr: string, deleted = false): string {
  const tag = deleted ? "w:delText" : "w:t";
  const body = `<${tag} xml:space="preserve">${escXml(text)}</${tag}>`;
  return `<w:r>${rPr}${body}</w:r>`;
}

/**
 * Rebuild a paragraph element with new text:
 *  - keeps <w:pPr> verbatim (alignment, spacing, heading style, indent)
 *  - carries the primary run's <w:rPr> so font/size/color/bold survive
 *  - collapses fragmented spellcheck/proofErr runs into one clean run
 *  - with trackChanges, emits <w:del>+<w:ins> pairs Word can Accept/Reject
 */
export function rewriteParagraph(pXml: string, newText: string, trackChanges: boolean): string {
  const open = paraOpenTag(pXml);
  const pPr = paraProps(pXml);
  const rPr = firstRunProps(pXml);
  const oldText = [...pXml.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((r) => unescXml(r[1])).join("");
  if (!trackChanges) {
    return `${open}${pPr}${styledRun(newText, rPr)}</w:p>`;
  }
  const del = oldText ? trackedWrap("del", styledRun(oldText, rPr, true)) : "";
  const ins = newText ? trackedWrap("ins", styledRun(newText, rPr)) : "";
  return `${open}${pPr}${del}${ins}</w:p>`;
}

/** Build a brand-new paragraph cloned from a template paragraph's styling. */
export function cloneParagraph(templateXml: string, text: string, trackChanges: boolean): string {
  const open = paraOpenTag(templateXml);
  const pPr = paraProps(templateXml);
  const rPr = firstRunProps(templateXml);
  const run = styledRun(text, rPr);
  return `${open}${pPr}${trackChanges ? trackedWrap("ins", run) : run}</w:p>`;
}

// ---------------------------------------------------------------------------
// Operations patcher
// ---------------------------------------------------------------------------

export interface DocxOperation {
  /** P<n> or T<n>:R<n>:C<n> */
  targetId: string;
  action: "replace" | "insert_after" | "delete";
  text?: string;
  trackChanges?: boolean;
}

export interface PatchResult {
  ok: boolean;
  xml: string;
  appliedCount: number;
  summary: string[];
  errors: string[];
}

/** Apply structured operations to document.xml. Positions are resolved up-front
 *  and edits applied back-to-front so earlier byte spans stay valid. */
export function patchDocxXml(docXml: string, operations: DocxOperation[]): PatchResult {
  const map = scanDocx(docXml);
  const byPid = new Map(map.paragraphs.map((p) => [p.pid, p]));
  const errors: string[] = [];
  const summary: string[] = [];

  interface Edit {
    start: number;
    end: number;
    replacement: string;
    label: string;
    insertAt?: number;
  }
  const edits: Edit[] = [];

  for (const op of operations) {
    const id = String(op.targetId ?? "").trim();
    let para = byPid.get(id.toUpperCase());
    if (!para && /^T\d+:R\d+:C\d+$/i.test(id)) {
      // cell address → first paragraph inside that cell
      para = map.paragraphs.find((p) => p.cellId === id.toUpperCase());
    }
    if (!para) {
      errors.push(`targetId "${id}" not found in document map`);
      continue;
    }
    const pXml = docXml.slice(para.start, para.end);
    const track = op.trackChanges === true;
    const text = op.text ?? "";

    if (op.action === "replace") {
      edits.push({
        start: para.start,
        end: para.end,
        replacement: rewriteParagraph(pXml, text, track),
        label: `${para.pid} replaced (${para.text.slice(0, 40)} → ${text.slice(0, 40)})`,
      });
    } else if (op.action === "delete") {
      if (track) {
        edits.push({
          start: para.start,
          end: para.end,
          replacement: rewriteParagraph(pXml, "", true),
          label: `${para.pid} marked deleted (tracked)`,
        });
      } else {
        edits.push({ start: para.start, end: para.end, replacement: "", label: `${para.pid} deleted` });
      }
    } else if (op.action === "insert_after") {
      edits.push({
        start: para.end,
        end: para.end,
        replacement: cloneParagraph(pXml, text, track),
        label: `inserted after ${para.pid}`,
      });
    } else {
      errors.push(`unknown action "${op.action}" for ${id}`);
    }
  }

  // back-to-front so byte offsets stay valid
  edits.sort((a, b) => b.start - a.start);
  let xml = docXml;
  for (const e of edits) {
    xml = xml.slice(0, e.start) + e.replacement + xml.slice(e.end);
    summary.push(e.label);
  }
  summary.reverse();

  return { ok: errors.length === 0, xml, appliedCount: edits.length, summary, errors };
}

// ---------------------------------------------------------------------------
// Legacy find/replace mapped onto paragraph spans (fragmented-run safe)
// ---------------------------------------------------------------------------

export interface FindReplace {
  find: string;
  replace?: string;
  trackChanges?: boolean;
}

/** Replace exact text across paragraph boundaries of fragmented runs while
 *  preserving styling — superior to run-level string replace because it always
 *  collapses the paragraph cleanly. Returns count applied. */
export function replaceInDocxXml(docXml: string, reps: FindReplace[]): PatchResult {
  const map = scanDocx(docXml);
  const ops: DocxOperation[] = [];
  const errors: string[] = [];
  const summary: string[] = [];
  let applied = 0;

  for (const r of reps) {
    if (!r.find) continue;
    const hits = map.paragraphs.filter((p) => p.text.includes(r.find));
    if (!hits.length) {
      errors.push(`"${r.find.slice(0, 60)}" not found in any paragraph`);
      continue;
    }
    for (const p of hits) {
      const merged = p.text.split(r.find).join(r.replace ?? "");
      // semantic no-op (find === replace): rewriting would only collapse runs,
      // producing a byte-diff with zero content change — a false success.
      if (merged === p.text) continue;
      ops.push({ targetId: p.pid, action: "replace", text: merged, trackChanges: r.trackChanges });
      applied++;
      summary.push(`"${r.find.slice(0, 40)}" → "${(r.replace ?? "").slice(0, 40)}" in ${p.pid}`);
    }
  }
  const patched = patchDocxXml(docXml, ops);
  return { ok: errors.length === 0, xml: patched.xml, appliedCount: applied, summary, errors };
}

// ---------------------------------------------------------------------------
// Integrity guard
// ---------------------------------------------------------------------------

export function validateDocxXml(xml: string): { valid: boolean; error?: string } {
  const res = XMLValidator.validate(xml);
  if (res === true) return { valid: true };
  return { valid: false, error: `patched XML malformed: ${res.err.msg} (line ${res.err.line})` };
}

// ---------------------------------------------------------------------------
// From-scratch generation with the `docx` package
// ---------------------------------------------------------------------------

export interface DocxSpec {
  title?: string;
  sections?: Array<{
    heading?: string;
    headingLevel?: 1 | 2 | 3;
    paragraphs?: string[];
    bullets?: string[];
    table?: { headers?: string[]; rows: string[][] };
  }>;
}

export async function createDocxFromSpec(spec: DocxSpec): Promise<Buffer> {
  const {
    Document,
    Packer,
    Paragraph,
    TextRun,
    HeadingLevel,
    Table,
    TableRow,
    TableCell,
    WidthType,
    AlignmentType,
  } = await import("docx");

  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [];
  const heads = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3];

  if (spec.title) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 320 },
        children: [new TextRun({ text: spec.title, bold: true, size: 48 })],
      }),
    );
  }

  for (const sec of spec.sections ?? []) {
    if (sec.heading) {
      const lvl = heads[Math.min(Math.max((sec.headingLevel ?? 1) - 1, 0), 2)];
      children.push(new Paragraph({ heading: lvl, spacing: { before: 280, after: 120 }, children: [new TextRun(sec.heading)] }));
    }
    for (const p of sec.paragraphs ?? []) {
      children.push(new Paragraph({ spacing: { after: 160 }, children: [new TextRun(p)] }));
    }
    for (const b of sec.bullets ?? []) {
      children.push(new Paragraph({ bullet: { level: 0 }, spacing: { after: 80 }, children: [new TextRun(b)] }));
    }
    if (sec.table && sec.table.rows.length) {
      const widths = 9_360 / Math.max(sec.table.rows[0].length, 1);
      const mkRow = (cells: string[], header = false) =>
        new TableRow({
          children: cells.map(
            (c) =>
              new TableCell({
                width: { size: widths, type: WidthType.DXA },
                children: [new Paragraph({ children: [new TextRun({ text: c, bold: header })] })],
              }),
          ),
        });
      children.push(
        new Table({
          rows: [...(sec.table.headers?.length ? [mkRow(sec.table.headers, true)] : []), ...sec.table.rows.map((r) => mkRow(r))],
        }),
      );
    }
  }

  const doc = new Document({
    creator: "LocalCrew",
    title: spec.title ?? "Document",
    sections: [{ children: children as never }],
  });
  return Packer.toBuffer(doc);
}
