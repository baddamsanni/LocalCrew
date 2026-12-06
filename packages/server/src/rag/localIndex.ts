import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * Local "Second Brain" index — zero external services.
 *
 * Layout (~/.localcrew/index/brain.db):
 *  - files(path PK, mtimeMs, sizeBytes, indexedAt, chunkCount) — incremental
 *    skip: unchanged mtime+size ⇒ never re-extracted.
 *  - chunks_fts — FTS5 virtual table (porter + unicode61) for BM25 keyword
 *    search over ~400-token chunks with 50-token overlap.
 *  - chunk_embeddings(chunkKey PK, dim, vector BLOB) — normalized Float32
 *    vectors for cosine-similarity semantic search when a local embedding
 *    GGUF is available; pure FTS5 BM25 + fuzzy phrase matching otherwise.
 *
 * Hybrid retrieval fuses both ranked lists with Reciprocal Rank Fusion (RRF)
 * so keyword and semantic hits complement each other.
 */

export interface IndexProgress {
  filesDone: number;
  filesTotal: number;
  currentFile?: string;
}

export interface SearchHit {
  filePath: string;
  filename: string;
  chunkIndex: number;
  snippet: string;
  score: number;
}

export interface IndexStatus {
  enabled: boolean;
  indexing: boolean;
  files: number;
  chunks: number;
  lastIndexedAt?: string;
  embedder: "ready" | "fts-only" | "loading";
  progress?: IndexProgress;
}

/** ~400 tokens ≈ 1600 chars; 50-token overlap ≈ 200 chars. */
const CHUNK_CHARS = 1600;
const CHUNK_OVERLAP = 200;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_DEPTH = 8;
const SKIP_DIRS = new Set(["node_modules", ".git", ".Trash", ".next", "dist", "build"]);
const INDEXABLE_EXT = new Set([".md", ".txt", ".csv", ".json", ".pdf", ".docx"]);
const RRF_K = 60;
const CANDIDATES = 50;
const MAX_RESULT_TOKENS = 2000; // ~8000 chars — hard cap for the model's context

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  mtimeMs INTEGER NOT NULL,
  sizeBytes INTEGER NOT NULL,
  indexedAt TEXT NOT NULL,
  chunkCount INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  filePath UNINDEXED,
  chunkIndex UNINDEXED,
  content,
  tokenize='porter unicode61'
);
CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunkKey TEXT PRIMARY KEY,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL
);
`;

const chunkKey = (filePath: string, chunkIndex: number) => `${filePath}#${chunkIndex}`;

/** Split text into ~400-token chunks with ~50-token overlap (char approximation). */
export function chunkText(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP): string[] {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
  if (!clean) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    // Prefer breaking on a paragraph/line/sentence boundary near the end.
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const boundary = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf("\n"),
        window.lastIndexOf(". "),
        window.lastIndexOf("; "),
      );
      if (boundary > size * 0.5) end = start + boundary + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

/** Extract plain text from a supported file. Returns undefined for unsupported/binary. */
export async function extractText(filePath: string): Promise<string | undefined> {
  const ext = path.extname(filePath).toLowerCase();
  if (!INDEXABLE_EXT.has(ext)) return undefined;
  try {
    if (ext === ".pdf") {
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: new Uint8Array(fs.readFileSync(filePath)) });
      try {
        const res = await parser.getText();
        return res.text;
      } finally {
        await parser.destroy();
      }
    }
    if (ext === ".docx") {
      const mammoth = (await import("mammoth")).default;
      const { value } = await mammoth.extractRawText({ path: filePath });
      return value;
    }
    const text = fs.readFileSync(filePath, "utf8");
    // Binary-ish guard: NUL bytes mean it's not really text.
    if (text.includes("\u0000")) return undefined;
    return text;
  } catch {
    return undefined;
  }
}

export interface Embedder {
  readonly dim: number;
  embed(text: string): Promise<Float32Array | undefined>;
  dispose(): Promise<void>;
}

/** L2-normalize in place — stored vectors are unit-length so dot = cosine. */
function normalize(vec: Float32Array): Float32Array {
  let n = 0;
  for (const v of vec) n += v * v;
  n = Math.sqrt(n);
  if (n === 0) return vec;
  for (let i = 0; i < vec.length; i++) vec[i] /= n;
  return vec;
}

interface FtsRow {
  rowid: number;
  filePath: string;
  chunkIndex: number;
  content: string;
  score: number;
}

/**
 * The Second Brain index. Construct with the allowed folders (resolved live
 * so config edits apply without restart) and an optional embedder factory —
 * when absent or failing, search degrades to pure FTS5 BM25 + fuzzy phrases.
 */
export class LocalBrainIndex {
  private db: DatabaseSync;
  private embedder?: Embedder;
  private embedderState: "idle" | "loading" | "ready" | "unavailable" = "idle";
  private indexing = false;
  private progress: IndexProgress = { filesDone: 0, filesTotal: 0 };

  constructor(
    private opts: {
      dbPath: string;
      allowedDirs: () => string[];
      /** Factory — return undefined when no embedding model is installed. */
      createEmbedder?: () => Promise<Embedder | undefined>;
      onProgress?: (p: IndexProgress) => void;
    },
  ) {
    fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true });
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec(SCHEMA);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  status(): IndexStatus {
    const files = (this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
    const chunks = (this.db.prepare("SELECT COUNT(*) AS n FROM chunks_fts").get() as { n: number }).n;
    const last = this.db.prepare("SELECT MAX(indexedAt) AS t FROM files").get() as { t: string | null };
    return {
      enabled: true,
      indexing: this.indexing,
      files,
      chunks,
      lastIndexedAt: last.t ?? undefined,
      embedder:
        this.embedderState === "ready" ? "ready" : this.embedderState === "loading" ? "loading" : this.embedder ? "ready" : "fts-only",
      progress: this.indexing ? { ...this.progress } : undefined,
    };
  }

  /** Walk + extract + index every supported file under the allowed dirs. */
  async reindex(): Promise<{ files: number; chunks: number; skipped: number }> {
    if (this.indexing) return { files: -1, chunks: -1, skipped: -1 };
    this.indexing = true;
    const seen = new Set<string>();
    let skipped = 0;
    try {
      // Collect candidates first so progress has a real denominator.
      const candidates: string[] = [];
      const walk = (dir: string, depth: number) => {
        if (depth > MAX_DEPTH) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name.startsWith(".") && e.name !== ".") {
            if (e.isDirectory() && !SKIP_DIRS.has(e.name)) continue;
            if (!e.isDirectory()) continue;
          }
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            walk(full, depth + 1);
          } else if (e.isFile() && INDEXABLE_EXT.has(path.extname(e.name).toLowerCase())) {
            candidates.push(full);
          }
        }
      };
      for (const dir of this.opts.allowedDirs()) walk(dir, 0);

      this.progress = { filesDone: 0, filesTotal: candidates.length };
      this.opts.onProgress?.(this.progress);

      const existing = new Map(
        (this.db.prepare("SELECT path, mtimeMs, sizeBytes FROM files").all() as Array<{ path: string; mtimeMs: number; sizeBytes: number }>).map(
          (r) => [r.path, r],
        ),
      );

      for (const file of candidates) {
        this.progress.currentFile = file;
        seen.add(file);
        try {
          const st = fs.statSync(file);
          if (st.size > MAX_FILE_BYTES || st.size === 0) {
            skipped++;
            continue;
          }
          const prev = existing.get(file);
          if (prev && prev.mtimeMs === st.mtimeMs && prev.sizeBytes === st.size) {
            skipped++; // unchanged — keep existing chunks
            continue;
          }
          const text = await extractText(file);
          if (text === undefined || !text.trim()) {
            this.removeFile(file);
            skipped++;
            continue;
          }
          await this.indexFile(file, st.mtimeMs, st.size, text);
        } catch {
          skipped++;
        }
        this.progress.filesDone++;
        this.opts.onProgress?.(this.progress);
      }

      // Drop index rows for files that disappeared or left the allowlist.
      const stale = [...existing.keys()].filter((p) => !seen.has(p));
      for (const p of stale) this.removeFile(p);
      this.progress.currentFile = undefined;
      return {
        files: this.progress.filesTotal - skipped,
        chunks: (this.db.prepare("SELECT COUNT(*) AS n FROM chunks_fts").get() as { n: number }).n,
        skipped,
      };
    } finally {
      this.indexing = false;
      this.opts.onProgress?.(this.progress);
    }
  }

  /** Index (or re-index) a single file's extracted text. */
  private async indexFile(filePath: string, mtimeMs: number, sizeBytes: number, text: string): Promise<void> {
    this.removeFile(filePath);
    const chunks = chunkText(text);
    const ins = this.db.prepare(
      "INSERT INTO chunks_fts (filePath, chunkIndex, content) VALUES (?, ?, ?)",
    );
    const now = new Date().toISOString();
    for (let i = 0; i < chunks.length; i++) {
      ins.run(filePath, i, chunks[i]);
    }
    this.db
      .prepare(
        `INSERT INTO files (path, mtimeMs, sizeBytes, indexedAt, chunkCount) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET mtimeMs=excluded.mtimeMs, sizeBytes=excluded.sizeBytes,
           indexedAt=excluded.indexedAt, chunkCount=excluded.chunkCount`,
      )
      .run(filePath, mtimeMs, sizeBytes, now, chunks.length);

    // Embeddings are best-effort — generated lazily only when an embedder exists.
    if (this.opts.createEmbedder && chunks.length) {
      void this.embedChunks(filePath, chunks).catch(() => undefined);
    }
  }

  private async embedChunks(filePath: string, chunks: string[]): Promise<void> {
    const emb = await this.getEmbedder();
    if (!emb) return;
    const upsert = this.db.prepare(
      "INSERT INTO chunk_embeddings (chunkKey, dim, vector) VALUES (?, ?, ?) ON CONFLICT(chunkKey) DO UPDATE SET dim=excluded.dim, vector=excluded.vector",
    );
    for (let i = 0; i < chunks.length; i++) {
      const vec = await emb.embed(chunks[i]);
      if (!vec) continue;
      normalize(vec);
      upsert.run(chunkKey(filePath, i), vec.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
    }
  }

  private async getEmbedder(): Promise<Embedder | undefined> {
    if (this.embedder) return this.embedder;
    if (this.embedderState === "unavailable" || !this.opts.createEmbedder) return undefined;
    if (this.embedderState === "loading") return undefined;
    this.embedderState = "loading";
    try {
      this.embedder = await this.opts.createEmbedder();
      this.embedderState = this.embedder ? "ready" : "unavailable";
    } catch {
      this.embedderState = "unavailable";
    }
    return this.embedder;
  }

  private removeFile(filePath: string): void {
    const rows = this.db
      .prepare("SELECT rowid FROM chunks_fts WHERE filePath = ?")
      .all(filePath) as Array<{ rowid: number }>;
    const del = this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
    for (const r of rows) del.run(r.rowid);
    this.db.prepare("DELETE FROM files WHERE path = ?").run(filePath);
    this.db.prepare("DELETE FROM chunk_embeddings WHERE chunkKey LIKE ? ESCAPE '\\'").run(`${filePath.replace(/[%_\\]/g, (c) => `\\${c}`)}#%`);
  }

  /** Escape a user query into a safe FTS5 MATCH expression (OR of quoted terms). */
  private ftsQuery(raw: string): string | undefined {
    const terms = raw
      .replace(/"/g, " ")
      .split(/[^\p{L}\p{N}_]+/u)
      .map((t) => t.trim())
      .filter((t) => t.length > 1);
    if (!terms.length) return undefined;
    return terms.map((t) => `"${t}"`).join(" OR ");
  }

  private ftsSearch(query: string, folderFilter?: string, limit = CANDIDATES): FtsRow[] {
    const match = this.ftsQuery(query);
    if (!match) return [];
    const likeEscape = (s: string) => s.replace(/[%_\\]/g, (c) => `\\${c}`);
    const where = folderFilter ? " AND filePath LIKE ? ESCAPE '\\'" : "";
    const args: Array<string | number> = folderFilter ? [match, `${likeEscape(folderFilter)}/%`] : [match];
    try {
      return this.db
        .prepare(
          `SELECT rowid, filePath, chunkIndex, content, bm25(chunks_fts) AS score
           FROM chunks_fts WHERE chunks_fts MATCH ?${where}
           ORDER BY score LIMIT ?`,
        )
        .all(...args, limit) as unknown as FtsRow[];
    } catch {
      return [];
    }
  }

  /** Fuzzy phrase fallback — substring match when FTS5 finds nothing. */
  private fuzzySearch(query: string, folderFilter?: string, limit = CANDIDATES): FtsRow[] {
    const needle = query.trim().toLowerCase();
    if (needle.length < 3) return [];
    const likeEscape = (s: string) => s.replace(/[%_\\]/g, (c) => `\\${c}`);
    const like = `%${likeEscape(needle)}%`;
    const where = folderFilter ? " AND filePath LIKE ? ESCAPE '\\'" : "";
    const args: Array<string | number> = folderFilter ? [like, `${likeEscape(folderFilter)}/%`] : [like];
    try {
      return this.db
        .prepare(
          `SELECT rowid, filePath, chunkIndex, content, 0 AS score
           FROM chunks_fts WHERE lower(content) LIKE ? ESCAPE '\\'${where}
           LIMIT ?`,
        )
        .all(...args, limit) as unknown as FtsRow[];
    } catch {
      return [];
    }
  }

  private async vectorSearch(query: string, folderFilter: string | undefined): Promise<Map<string, number>> {
    const emb = await this.getEmbedder();
    if (!emb) return new Map();
    const qvec = await emb.embed(query);
    if (!qvec) return new Map();
    normalize(qvec);
    // Cosine over stored normalized vectors — personal-scale index, brute force is fine.
    const rows = this.db
      .prepare("SELECT chunkKey, vector FROM chunk_embeddings")
      .all() as Array<{ chunkKey: string; vector: Uint8Array }>;
    const scores = new Map<string, number>();
    for (const r of rows) {
      if (folderFilter && !r.chunkKey.startsWith(`${folderFilter}#`)) continue;
      const buf = r.vector;
      const n = Math.floor(buf.length / 4);
      if (n !== qvec.length) continue;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      let dot = 0;
      for (let i = 0; i < n; i++) dot += qvec[i] * dv.getFloat32(i * 4, true);
      scores.set(r.chunkKey, dot); // vectors are L2-normalized at write time → dot = cosine
    }
    return scores;
  }

  /**
   * Hybrid search: FTS5 BM25 + (optional) embedding cosine, fused with RRF.
   * Returns at most `topK` hits capped to ~2000 tokens of snippet text.
   */
  async search(rawQuery: string, opts: { folder?: string; topK?: number } = {}): Promise<SearchHit[]> {
    const query = rawQuery.trim();
    if (!query) return [];
    const topK = Math.min(Math.max(Math.trunc(opts.topK ?? 5), 1), 20);
    const folder = opts.folder ? path.resolve(opts.folder) : undefined;

    const fts = this.ftsSearch(query, folder);
    const fuzzy = fts.length >= 3 ? [] : this.fuzzySearch(query, folder);
    const keywordRows = [...fts, ...fuzzy];

    // RRF over keyword ranks.
    const rrf = new Map<string, { row?: FtsRow; vecScore?: number; score: number }>();
    keywordRows.forEach((row, rank) => {
      const key = chunkKey(row.filePath, row.chunkIndex);
      const e = rrf.get(key) ?? { row, score: 0 };
      e.row = row;
      e.score += 1 / (RRF_K + rank);
      rrf.set(key, e);
    });

    // Vector leg — only when an embedder is available.
    const vecScores = await this.vectorSearch(query, folder);
    const vecRanked = [...vecScores.entries()]
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, CANDIDATES);
    vecRanked.forEach(([key, s], rank) => {
      const e = rrf.get(key) ?? { score: 0, vecScore: s };
      e.vecScore = s;
      e.score += 1 / (RRF_K + rank);
      rrf.set(key, e);
    });

    const hits: SearchHit[] = [];
    let tokenBudget = MAX_RESULT_TOKENS;
    const sorted = [...rrf.entries()].sort((a, b) => b[1].score - a[1].score);

    for (const [key, e] of sorted) {
      if (hits.length >= topK || tokenBudget <= 0) break;
      let row = e.row;
      let snippet = "";
      if (row) {
        snippet = row.content;
      } else {
        // Vector-only hit — fetch the chunk text back from FTS by key parts.
        const [fp, ci] = key.split("#");
        const r = this.db
          .prepare("SELECT content FROM chunks_fts WHERE filePath = ? AND chunkIndex = ?")
          .get(fp, Number(ci)) as { content: string } | undefined;
        snippet = r?.content ?? "";
        row = { rowid: 0, filePath: fp, chunkIndex: Number(ci), content: snippet, score: 0 };
      }
      // ~2000-token total cap: truncate each snippet to fit the remaining budget.
      const maxChars = Math.max(400, tokenBudget * 4);
      if (snippet.length > maxChars) snippet = `${snippet.slice(0, maxChars)}…`;
      const tokens = Math.ceil(snippet.length / 4);
      tokenBudget -= tokens;
      hits.push({
        filePath: row.filePath,
        filename: path.basename(row.filePath),
        chunkIndex: row.chunkIndex,
        snippet,
        score: Math.round(e.score * 1000) / 1000,
      });
    }
    return hits;
  }

  async dispose(): Promise<void> {
    await this.embedder?.dispose().catch(() => undefined);
    this.close();
  }
}
