import fs from "node:fs";
import path from "node:path";
import type { Embedder } from "./localIndex.js";

/**
 * Optional local embedding backend for the Second Brain.
 *
 * Chat GGUFs (Gemma etc.) can't produce embeddings, so this only activates
 * when a dedicated embedding model — nomic-embed-text, all-MiniLM, BGE, … —
 * is present in the models dir. Anything else ⇒ the index degrades to pure
 * FTS5 BM25 + fuzzy phrase matching with zero errors.
 */

const EMBED_NAME_RE = /embed|bge-|minilm|e5-|gte-/i;

/** Find a .gguf that looks like a dedicated embedding model. */
export function findEmbeddingModel(modelsDir: string): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(modelsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith(".gguf")) continue;
    if (EMBED_NAME_RE.test(e.name)) return path.join(modelsDir, e.name);
  }
  return undefined;
}

/**
 * Lazily loads the embedding model on first use and returns an Embedder.
 * Returns undefined when no embedding GGUF is installed or loading fails —
 * callers treat that as "semantic leg unavailable", never an error.
 */
export async function createLocalEmbedder(modelsDir: string): Promise<Embedder | undefined> {
  const modelPath = findEmbeddingModel(modelsDir);
  if (!modelPath) return undefined;
  try {
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama({ gpu: "auto" });
    const model = await llama.loadModel({ modelPath });
    const context = await model.createEmbeddingContext({ contextSize: { min: 512, max: 8192 } });
    return {
      dim: model.embeddingVectorSize || 384,
      embed: async (text: string) => {
        // Embedding contexts have a small window — truncate long chunks.
        const input = text.length > 6000 ? text.slice(0, 6000) : text;
        const res = await context.getEmbeddingFor(input);
        return Float32Array.from(res.vector);
      },
      dispose: async () => {
        await context.dispose().catch(() => undefined);
        await model.dispose().catch(() => undefined);
        await llama.dispose().catch(() => undefined);
      },
    };
  } catch {
    return undefined;
  }
}
