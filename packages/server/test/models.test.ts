import { describe, expect, it } from "vitest";
import { isModelAllowed, modelCards, selectModels, TIER } from "../src/models.js";

describe("selectModels — RAM tier matrix", () => {
  it("<16 GB RAM recommends 4B only", () => {
    for (const ram of [4, 8, 12, 15.9]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.small);
      expect(sel.allowedIds).toEqual([TIER.small]);
    }
  });

  it("≥16 GB recommends Gemma 4 E4B with both tiers selectable", () => {
    for (const ram of [16, 20, 23.9, 24, 32, 64, 128]) {
      for (const isAppleSilicon of [true, false]) {
        const sel = selectModels({ totalRamGb: ram, isAppleSilicon });
        expect(sel.recommendedId).toBe(TIER.medium);
        expect(sel.allowedIds).toEqual([TIER.small, TIER.medium]);
      }
    }
  });
});

describe("isModelAllowed / modelCards", () => {
  it("blocks downloads above the tier", () => {
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.medium)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.small)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.medium)).toBe(true);
  });

  it("rejects unknown model ids", () => {
    expect(isModelAllowed({ totalRamGb: 64, isAppleSilicon: false }, "gemma-3-27b-q4km")).toBe(false);
    expect(isModelAllowed({ totalRamGb: 64, isAppleSilicon: false }, "nonexistent")).toBe(false);
  });

  it("the recommended model is always downloadable", () => {
    for (const ram of [4, 8, 15.9, 16, 18, 20, 23.9, 24, 32, 64]) {
      for (const isAppleSilicon of [true, false]) {
        const cards = modelCards({ totalRamGb: ram, isAppleSilicon });
        const rec = cards.find((c) => c.recommended);
        expect(rec, `ram=${ram} appleSilicon=${isAppleSilicon}`).toBeDefined();
        expect(rec!.allowed).toBe(true);
      }
    }
  });

  it("marks exactly one card as recommended", () => {
    const cards = modelCards({ totalRamGb: 32, isAppleSilicon: false });
    expect(cards.filter((c) => c.recommended)).toHaveLength(1);
    expect(cards.find((c) => c.id === TIER.medium)?.recommended).toBe(true);
    expect(cards.every((c) => c.allowed)).toBe(true);
  });
});
