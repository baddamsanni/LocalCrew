/**
 * Central registry of downloadable GGUF models.
 *
 * These point at public Gemma 3 instruct GGUF builds on Hugging Face for
 * Development 1. To plug in custom fine-tuned .gguf artifacts (Development 2),
 * update `url`/`fileName`/`sha256` here — nothing else needs to change.
 */

export interface ModelDefinition {
  /** Stable identifier used by the API and persisted in SQLite. */
  id: string;
  /** Human-readable label, e.g. "Gemma 3 4B". */
  name: string;
  /** Parameter count in billions. */
  paramsB: number;
  /** llama.cpp quantization tag, e.g. "Q4_K_M". */
  quantization: string;
  /** Approximate download size in bytes (used for disk-space preflight + UI). */
  sizeBytes: number;
  /** Destination file name inside ~/.localcrew/models/. */
  fileName: string;
  /** Direct .gguf URL (Hugging Face resolve link). */
  url: string;
  /** Optional expected SHA-256 of the completed file. */
  sha256?: string;
  /** Minimum free system RAM (GB) required for this tier to be selectable. */
  minRamGb: number;
  /** Native trained context (n_ctx_train) — values above this extrapolate. */
  trainContextSize?: number;
  description: string;
}

const GB = 1024 ** 3;

export const MODEL_REGISTRY: ModelDefinition[] = [
  {
    id: "gemma-3-4b-q4km",
    name: "Gemma 3 4B",
    paramsB: 4,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(2.8 * GB),
    fileName: "google_gemma-3-4b-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-3-4b-it-GGUF/resolve/main/google_gemma-3-4b-it-Q4_K_M.gguf",
    minRamGb: 4,
    trainContextSize: 131072,
    description: "Fastest and lightest. Runs comfortably on machines under 16 GB RAM.",
  },
  {
    id: "gemma-4-e4b-q4km",
    name: "Gemma 4 E4B",
    paramsB: 8,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(5.1 * GB),
    fileName: "google_gemma-4-E4B-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-4-E4B-it-GGUF/resolve/main/google_gemma-4-E4B-it-Q4_K_M.gguf",
    minRamGb: 8,
    trainContextSize: 131072,
    description: "Newer-generation instruct model. Runs on machines under 16 GB RAM.",
  },
  {
    id: "gemma-4-12b-q4km",
    name: "Gemma 4 12B",
    paramsB: 12,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(6.6 * GB),
    fileName: "gemma-4-12b-it-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/resolve/main/gemma-4-12b-it-Q4_K_M.gguf",
    minRamGb: 12,
    trainContextSize: 131072,
    description: "Sweet spot for 16 GB machines — sharper tool-calling than E4B.",
  },
  {
    id: "gemma-4-26b-a4b-q4km",
    name: "Gemma 4 26B A4B (MoE)",
    paramsB: 26,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(15.9 * GB),
    fileName: "google_gemma-4-26B-A4B-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-4-26B-A4B-it-GGUF/resolve/main/google_gemma-4-26B-A4B-it-Q4_K_M.gguf",
    minRamGb: 20,
    trainContextSize: 131072,
    description: "Mixture-of-experts — 26B quality at ~4B-class inference speed. Recommended on 24 GB+ machines.",
  },
  {
    id: "gemma-4-31b-q4km",
    name: "Gemma 4 31B",
    paramsB: 31,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(18.3 * GB),
    fileName: "google_gemma-4-31B-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-4-31B-it-GGUF/resolve/main/google_gemma-4-31B-it-Q4_K_M.gguf",
    minRamGb: 24,
    trainContextSize: 131072,
    description: "Largest dense model — best raw quality on 32 GB+ machines.",
  },
];

export function getModelById(id: string): ModelDefinition | undefined {
  return MODEL_REGISTRY.find((m) => m.id === id);
}
