import { describe, expect, it } from "vitest";
import { isModelAllowed, modelCards, selectModels, TIER } from "../src/models.js";

describe("selectModels — RAM tier matrix", () => {
  it("<8 GB RAM recommends Gemma 3 4B only", () => {
    for (const ram of [4, 6, 7.9]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.small);
      expect(sel.allowedIds).toEqual([TIER.small]);
    }
  });

  it("8–15 GB RAM recommends Gemma 4 E4B with 4B fallback", () => {
    for (const ram of [8, 12, 15.9]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.e4b);
      expect(sel.allowedIds).toEqual([TIER.small, TIER.e4b]);
    }
  });

  it("16–23 GB RAM recommends Gemma 4 12B with MoE optional", () => {
    for (const ram of [16, 18, 20, 23.9]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.mid);
      expect(sel.allowedIds).toEqual([TIER.small, TIER.e4b, TIER.mid, TIER.moe]);
    }
  });

  it("≥24 GB RAM recommends 26B A4B MoE with all tiers selectable", () => {
    for (const ram of [24, 32, 48, 64, 128]) {
      const sel = selectModels({ totalRamGb: ram, isAppleSilicon: false });
      expect(sel.recommendedId).toBe(TIER.moe);
      expect(sel.allowedIds).toEqual([TIER.small, TIER.e4b, TIER.mid, TIER.moe, TIER.large]);
    }
  });
});

describe("isModelAllowed / modelCards", () => {
  it("blocks downloads above the tier", () => {
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.mid)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.e4b)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 8, isAppleSilicon: false }, TIER.small)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.mid)).toBe(true);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.moe)).toBe(false);
    expect(isModelAllowed({ totalRamGb: 16, isAppleSilicon: false }, TIER.large)).toBe(false);
  });

  it("rejects unknown model ids", () => {
    expect(isModelAllowed({ totalRamGb: 64, isAppleSilicon: false }, "gemma-3-27b-q4km")).toBe(false);
    expect(isModelAllowed({ totalRamGb: 64, isAppleSilicon: false }, "nonexistent")).toBe(false);
  });

  it("the recommended model is always downloadable", () => {
    for (const ram of [4, 8, 12, 15.9, 16, 18, 20, 23.9, 24, 32, 64]) {
      for (const isAppleSilicon of [true, false]) {
        const cards = modelCards({ totalRamGb: ram, isAppleSilicon });
        const rec = cards.find((c) => c.recommended);
        expect(rec, `ram=${ram} appleSilicon=${isAppleSilicon}`).toBeDefined();
        expect(rec!.allowed).toBe(true);
      }
    }
  });

  it("marks exactly one card as recommended", () => {
    const cards = modelCards({ totalRamGb: 48, isAppleSilicon: false });
    expect(cards.filter((c) => c.recommended)).toHaveLength(1);
    expect(cards.find((c) => c.id === TIER.moe)?.recommended).toBe(true);
    expect(cards.every((c) => c.allowed)).toBe(true);
  });

  it("minRamGb still gates MoE/31B on marginal machines", () => {
    // 24 GB exactly: 26B A4B allowed (minRamGb 20), 31B allowed (minRamGb 24).
    const cards = modelCards({ totalRamGb: 24, isAppleSilicon: false });
    expect(cards.find((c) => c.id === TIER.moe)?.allowed).toBe(true);
    expect(cards.find((c) => c.id === TIER.large)?.allowed).toBe(true);
    // 20 GB: 26B allowed only if the tier matrix includes it and RAM suffices.
    const cards20 = modelCards({ totalRamGb: 20, isAppleSilicon: false });
    expect(cards20.find((c) => c.id === TIER.large)?.allowed).toBe(false);
  });
});
