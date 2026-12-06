import { getModelById, MODEL_REGISTRY, type ModelDefinition } from "./models.config.js";

/** Minimal hardware facts needed for tier selection — pure, testable input. */
export interface TierInput {
  totalRamGb: number;
  isAppleSilicon: boolean;
}

export interface ModelSelection {
  /** The single best-fit model id for this machine. */
  recommendedId: string;
  /** Model ids the user is allowed to download (always includes recommended). */
  allowedIds: string[];
  /** Human-readable explanation shown in onboarding. */
  reason: string;
}

export const TIER = {
  small: "gemma-3-4b-q4km",
  e4b: "gemma-4-e4b-q4km",
  mid: "gemma-4-12b-q4km",
  moe: "gemma-4-26b-a4b-q4km",
  large: "gemma-4-31b-q4km",
} as const;

/**
 * RAM-based model tier matrix:
 *  - < 8 GB RAM    → Gemma 3 4B recommended (only tier that fits)
 *  - 8–15 GB       → Gemma 4 E4B recommended; 4B selectable
 *  - 16–23 GB      → Gemma 4 12B recommended; 26B A4B MoE optional (20 GB+)
 *  - ≥ 24 GB       → Gemma 4 26B A4B (MoE) recommended; 31B Dense optional
 */
export function selectModels(input: TierInput): ModelSelection {
  const { totalRamGb } = input;

  if (totalRamGb < 8) {
    return {
      recommendedId: TIER.small,
      allowedIds: [TIER.small],
      reason: `${totalRamGb} GB RAM — Gemma 3 4B is the only tier that fits comfortably.`,
    };
  }

  if (totalRamGb < 16) {
    return {
      recommendedId: TIER.e4b,
      allowedIds: [TIER.small, TIER.e4b],
      reason: `${totalRamGb} GB RAM — Gemma 4 E4B fits comfortably; the 3 4B stays available for max speed.`,
    };
  }

  if (totalRamGb < 24) {
    return {
      recommendedId: TIER.mid,
      allowedIds: [TIER.small, TIER.e4b, TIER.mid, TIER.moe],
      reason: `${totalRamGb} GB RAM — Gemma 4 12B is the sweet spot; the 26B MoE is optional if you have headroom.`,
    };
  }

  return {
    recommendedId: TIER.moe,
    allowedIds: [TIER.small, TIER.e4b, TIER.mid, TIER.moe, TIER.large],
    reason: `${totalRamGb} GB RAM — Gemma 4 26B A4B (MoE) gives 26B quality at fast inference speed; 31B Dense is available for max quality.`,
  };
}

/** Registry rows annotated with recommendation/permission for this machine. */
export interface ModelCard extends ModelDefinition {
  recommended: boolean;
  allowed: boolean;
}

export function modelCards(input: TierInput): ModelCard[] {
  const sel = selectModels(input);
  return MODEL_REGISTRY.map((m) => ({
    ...m,
    recommended: m.id === sel.recommendedId,
    allowed: sel.allowedIds.includes(m.id) && input.totalRamGb >= m.minRamGb,
  }));
}

export function isModelAllowed(input: TierInput, modelId: string): boolean {
  const def = getModelById(modelId);
  if (!def) return false;
  const sel = selectModels(input);
  return sel.allowedIds.includes(modelId) && input.totalRamGb >= def.minRamGb;
}
