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
    description: "Fastest and lightest. Runs comfortably on machines under 16 GB RAM.",
  },
  {
    id: "gemma-3-12b-q4km",
    name: "Gemma 3 12B",
    paramsB: 12,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(7.8 * GB),
    fileName: "google_gemma-3-12b-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-3-12b-it-GGUF/resolve/main/google_gemma-3-12b-it-Q4_K_M.gguf",
    minRamGb: 16,
    description: "Best quality-per-GB on 16 GB Apple Silicon (unified memory).",
  },
  {
    id: "gemma-3-27b-q3km",
    name: "Gemma 3 27B (Q3)",
    paramsB: 27,
    quantization: "Q3_K_M",
    sizeBytes: Math.round(13.2 * GB),
    fileName: "google_gemma-3-27b-it-Q3_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-3-27b-it-GGUF/resolve/main/google_gemma-3-27b-it-Q3_K_M.gguf",
    minRamGb: 16,
    description: "Largest model that squeezes onto 16 GB Apple Silicon, at reduced precision.",
  },
  {
    id: "gemma-3-27b-q4km",
    name: "Gemma 3 27B",
    paramsB: 27,
    quantization: "Q4_K_M",
    sizeBytes: Math.round(16.5 * GB),
    fileName: "google_gemma-3-27b-it-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/google_gemma-3-27b-it-GGUF/resolve/main/google_gemma-3-27b-it-Q4_K_M.gguf",
    minRamGb: 24,
    description: "Highest quality tier. Needs >16 GB RAM (recommended on 24 GB+).",
  },
];

export function getModelById(id: string): ModelDefinition | undefined {
  return MODEL_REGISTRY.find((m) => m.id === id);
}
