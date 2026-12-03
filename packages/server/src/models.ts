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

/** Minimum RAM (GB) at which the top tier becomes the recommendation.
 *  Aligned with the 27B Q4 model's `minRamGb` so the recommended model is
 *  always downloadable. */
const TOP_TIER_MIN_RAM_GB = 24;

export const TIER = {
  small: "gemma-3-4b-q4km",
  medium: "gemma-3-12b-q4km",
  largeLite: "gemma-3-27b-q3km",
  large: "gemma-3-27b-q4km",
} as const;

/**
 * RAM-based model tier matrix:
 *  - < 16 GB RAM            → 4B only
 *  - 16–23 GB               → 12B recommended; 4B + 12B selectable,
 *                             plus 27B Q3 on Apple Silicon (unified memory)
 *  - ≥ 24 GB (32/64 GB+)    → 27B Q4 recommended; every tier selectable
 */
export function selectModels(input: TierInput): ModelSelection {
  const { totalRamGb, isAppleSilicon } = input;

  if (totalRamGb < 16) {
    return {
      recommendedId: TIER.small,
      allowedIds: [TIER.small],
      reason: `${totalRamGb} GB RAM — the 4B model fits comfortably and stays fast.`,
    };
  }

  if (totalRamGb < TOP_TIER_MIN_RAM_GB) {
    const allowed = isAppleSilicon
      ? [TIER.small, TIER.medium, TIER.largeLite]
      : [TIER.small, TIER.medium];
    return {
      recommendedId: TIER.medium,
      allowedIds: allowed,
      reason: isAppleSilicon
        ? `${totalRamGb} GB unified memory — 12B is the sweet spot; 27B (Q3) is available if you want max quality.`
        : `${totalRamGb} GB RAM — the 12B model offers the best quality-per-GB here.`,
    };
  }

  return {
    recommendedId: TIER.large,
    allowedIds: [TIER.small, TIER.medium, TIER.largeLite, TIER.large],
    reason: `${totalRamGb} GB RAM — plenty of headroom for the full 27B model at Q4 precision.`,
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
