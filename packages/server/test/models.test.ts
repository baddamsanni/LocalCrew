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

  it("16 GB Apple Silicon recommends 12B and allows 27B Q3", () => {
    const sel = selectModels({ totalRamGb: 16, isAppleSilicon: true });
    expect(sel.recommendedId).toBe(TIER.medium);
    expect(sel.allowedIds).toContain(TIER.small);
    expect(sel.allowedIds).toContain(TIER.medium);
    expect(sel.allowedIds).toContain(TIER.largeLite);
    expect(sel.allowedIds).not.toContain(TIER.large);
  });

  it("16 GB x64 recommends 12B without the 27B tiers", () => {
    const sel = selectModels({ totalRamGb: 16, isAppleSilicon: false });
    expect(sel.recommendedId).toBe(TIER.medium);
    expect(sel.allowedIds).toEqual([TIER.small, TIER.medium]);
  });

  it("≥24 GB recommends 27B Q4 with all tiers selectable", () => {
    for (const ram of [24, 32, 64, 128]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.large);
      expect(sel.allowedIds).toEqual([TIER.small, TIER.medium, TIER.largeLite, TIER.large]);
    }
  });

  it("boundary: 16–23 GB stays on the mid tier", () => {
    for (const ram of [16, 20, 23.9]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: true });
      expect(sel.recommendedId).toBe(TIER.medium);
    }
  });
});

describe("isModelAllowed / modelCards", () => {
  it("blocks downloads above the tier", () => {
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.medium)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.small)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.large)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: true }, TIER.largeLite)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 64, isAppleSilicon: false }, TIER.large)).toBe(true);
  });

  it("enforces per-model minRamGb even inside an allowed tier", () => {
    // 27B Q4 requires minRamGb 24 — blocked below that regardless of tier.
    expect(isModelAllowed({ totalRamGb: 23, isAppleSilicon: false }, TIER.large)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 24, isAppleSilicon: false }, TIER.large)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.large)).toBe(false);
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
    expect(cards.find((c) => c.id === TIER.large)?.recommended).toBe(true);
    expect(cards.every((c) => c.allowed)).toBe(true);
  });
});
