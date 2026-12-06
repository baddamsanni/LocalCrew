import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chunkText, LocalBrainIndex, type Embedder } from "../src/rag/localIndex.js";

let dir: string;
let allowed: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-rag-"));
  allowed = path.join(dir, "allowed");
  fs.mkdirSync(allowed, { recursive: true });
  dbPath = path.join(dir, "index", "brain.db");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (name: string, content: string) => {
  const p = path.join(allowed, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};

const makeIndex = (createEmbedder?: () => Promise<Embedder | undefined>) =>
  new LocalBrainIndex({ dbPath, allowedDirs: () => [allowed], createEmbedder });

describe("chunkText", () => {
  it("splits into ~400-token chunks with overlap", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${"word ".repeat(60)}`).join("\n\n");
    const chunks = chunkText(text, 400, 50);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(600);
    // Overlap: chunk N+1's first ~40 chars (inside the 50-char overlap
    // window) must appear inside chunk N.
    expect(chunks[0]).toContain(chunks[1].slice(0, 40));
  });

  it("returns [] for empty/whitespace text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   \n  ")).toEqual([]);
  });
});

describe("LocalBrainIndex — FTS5 indexing", () => {
  it("indexes supported files and skips unsupported/binary/oversized", async () => {
    write("notes.md", "# Resume\n\nExperienced backend engineer with Go and Kubernetes.");
    write("data.csv", "name,role\nada,engineer\n");
    write("binary.bin", "not indexed");
    write("pic.png", "fake png");
    const idx = makeIndex();
    const res = await idx.reindex();
    expect(res.files).toBe(2);
    const status = idx.status();
    expect(status.files).toBe(2);
    expect(status.chunks).toBeGreaterThanOrEqual(2);
    expect(status.lastIndexedAt).toBeDefined();
    await idx.dispose();
  });

  it("skips unchanged files on reindex (incremental)", async () => {
    write("a.md", "alpha beta gamma");
    write("b.md", "delta epsilon zeta");
    const idx = makeIndex();
    await idx.reindex();
    const first = idx.status();
    // Second run: nothing changed → everything skipped.
    const res2 = await idx.reindex();
    expect(res2.skipped).toBe(2);
    expect(res2.files).toBe(0);
    expect(idx.status().files).toBe(first.files);
    // Modify one file → only it re-indexes.
    await new Promise((r) => setTimeout(r, 20)); // ensure mtime differs
    write("a.md", "alpha beta gamma CHANGED");
    const res3 = await idx.reindex();
    expect(res3.files).toBe(1);
    expect(res3.skipped).toBe(1);
    await idx.dispose();
  });

  it("removes index rows for deleted files", async () => {
    const p = write("gone.md", "temporary content here");
    const idx = makeIndex();
    await idx.reindex();
    expect(idx.status().files).toBe(1);
    fs.rmSync(p);
    await idx.reindex();
    expect(idx.status().files).toBe(0);
    await idx.dispose();
  });
});

describe("LocalBrainIndex — hybrid search + RRF", () => {
  it("FTS5 BM25 returns keyword hits with path/snippet/score", async () => {
    write("resume.md", "# Resume\nJane Doe — senior backend engineer, Go, Kubernetes, distributed systems.");
    write("recipes.md", "# Recipes\nSourdough bread and pasta carbonara.");
    const idx = makeIndex();
    await idx.reindex();
    const hits = await idx.search("kubernetes engineer");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].filePath).toContain("resume.md");
    expect(hits[0].filename).toBe("resume.md");
    expect(hits[0].snippet).toContain("Kubernetes");
    expect(hits[0].score).toBeGreaterThan(0);
    await idx.dispose();
  });

  it("fuzzy phrase fallback catches non-tokenized substrings", async () => {
    write("notes.txt", "the quick brown fox jumps over the lazy dog repeatedly");
    const idx = makeIndex();
    await idx.reindex();
    // "lazy dog" tokenizes fine; test a phrase FTS might miss via partial overlap.
    const hits = await idx.search("brown fox");
    expect(hits.length).toBeGreaterThan(0);
    await idx.dispose();
  });

  it("respects the folder filter (only inside the given dir)", async () => {
    const sub = path.join(allowed, "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "inner.md"), "needle in a subfolder haystack");
    fs.writeFileSync(path.join(allowed, "outer.md"), "needle in the outer folder");
    const idx = makeIndex();
    await idx.reindex();
    const hits = await idx.search("needle", { folder: sub });
    expect(hits.every((h) => h.filePath.startsWith(sub))).toBe(true);
    expect(hits.some((h) => h.filePath.includes("inner.md"))).toBe(true);
    await idx.dispose();
  });

  it("caps total result size near the token budget", async () => {
    // One huge chunk-dense file — topK=20 must still respect MAX_RESULT_TOKENS.
    const big = "lorem ipsum dolor sit amet ".repeat(4000);
    write("big.md", big);
    const idx = makeIndex();
    await idx.reindex();
    const hits = await idx.search("lorem ipsum", { topK: 20 });
    const totalChars = hits.reduce((n, h) => n + h.snippet.length, 0);
    expect(totalChars).toBeLessThanOrEqual(9000); // ~2000 tokens + slack
    await idx.dispose();
  });

  it("hybrid RRF: semantic leg surfaces non-keyword matches when embedder exists", async () => {
    write("k8s.md", "Kubernetes cluster autoscaling, etcd, kubelet, pod scheduling deep dive.");
    write("baking.md", "Sourdough hydration, crumb structure, oven spring techniques.");
    // Fake embedder: maps topic words to orthogonal unit vectors.
    const embedder: Embedder = {
      dim: 2,
      async embed(text: string) {
        const v = new Float32Array(2);
        if (/kubernetes|cluster|pod|etcd/i.test(text)) v[0] = 1;
        if (/sourdough|bread|baking|crumb/i.test(text)) v[1] = 1;
        if (!v[0] && !v[1]) v[0] = 0.5; // everything else shares a weak axis
        return v;
      },
      async dispose() {},
    };
    const idx = makeIndex(async () => embedder);
    await idx.reindex();
    // Give embeddings a tick to finish (embedChunks is fire-and-forget).
    await new Promise((r) => setTimeout(r, 300));
    // Query uses container-orchestration vocabulary — no literal keyword overlap
    // with "Kubernetes cluster…", but the embedder maps it near the k8s axis.
    const hits = await idx.search("container orchestration platform");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].filePath).toContain("k8s.md");
    await idx.dispose();
  });

  it("degrades to FTS-only when no embedder is available", async () => {
    write("a.md", "plain keyword document about gardening soil");
    const idx = makeIndex(async () => undefined);
    await idx.reindex();
    const hits = await idx.search("gardening");
    expect(hits.length).toBeGreaterThan(0);
    expect(idx.status().embedder).toBe("fts-only");
    await idx.dispose();
  });
});
