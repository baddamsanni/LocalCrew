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
  medium: "gemma-4-e4b-q4km",
} as const;

/**
 * RAM-based model tier matrix:
 *  - < 16 GB RAM   → 4B only
 *  - ≥ 16 GB       → Gemma 4 E4B recommended; 4B + E4B selectable
 */
export function selectModels(input: TierInput): ModelSelection {
  const { totalRamGb } = input;

  if (totalRamGb < 16) {
    return {
      recommendedId: TIER.small,
      allowedIds: [TIER.small],
      reason: `${totalRamGb} GB RAM — the 4B model fits comfortably and stays fast.`,
    };
  }

  return {
    recommendedId: TIER.medium,
    allowedIds: [TIER.small, TIER.medium],
    reason: `${totalRamGb} GB RAM — Gemma 4 E4B is the sweet spot; the 4B stays available if you want max speed.`,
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
