import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { CONTEXT_LIMITS, compactNow, estimateTokens, needsCompaction, prepareContext } from "../src/context.js";
import { defaultContextSize } from "../src/engine.js";
import type { LLMProvider } from "../src/providers/types.js";
import type { SessionMessage } from "../src/workspace/store.js";

const mk = (i: number, len = 10): SessionMessage => ({
  role: i % 2 ? "assistant" : "user",
  content: `msg ${i} `.padEnd(len, "x"),
  ts: "t",
  seq: i,
});

const provider = (impl = async () => "BRIEF"): LLMProvider & { calls: any[] } => {
  const calls: any[] = [];
  return {
    calls,
    id: "openrouter",
    label: "Mock",
    modelName: "mock",
    isReady: () => true,
    readyHint: () => undefined,
    generateTurn: vi.fn(async (o: any) => {
      calls.push(o);
      return impl();
    }),
  } as any;
};

describe("context budget", () => {
  it("estimates tokens and triggers on count or size", () => {
    expect(estimateTokens([{ content: "abcd" }])).toBe(Math.ceil((4 + 16) / 4));
    expect(needsCompaction(Array.from({ length: 10 }, (_, i) => mk(i)))).toBe(false);
    // Message-count trigger.
    expect(
      needsCompaction(Array.from({ length: CONTEXT_LIMITS.maxMessages + 1 }, (_, i) => mk(i))),
    ).toBe(true);
    // Token trigger with few but huge messages.
    const big = mk(0, CONTEXT_LIMITS.maxEstTokens * 4 + 64);
    expect(needsCompaction([big])).toBe(true);
    // Note chips never count toward the budget.
    const notes = Array.from({ length: 30 }, (_, i) => ({ ...mk(i), kind: "note" as const }));
    expect(needsCompaction(notes)).toBe(false);
  });

  it("replays history verbatim under budget — zero model calls on a brain switch", async () => {
    const p = provider();
    const msgs = Array.from({ length: 6 }, (_, i) => mk(i));
    const ctx = await prepareContext({ messages: msgs, provider: p });
    expect(p.generateTurn).not.toHaveBeenCalled();
    expect(ctx.contextNote).toBeUndefined();
    expect(ctx.messages).toEqual(msgs.map(({ role, content }) => ({ role, content })));
  });

  it("compacts older turns over budget and caches the rolling summary", async () => {
    const p = provider();
    const msgs = Array.from({ length: 30 }, (_, i) => mk(i));
    const saved: any[] = [];
    const ctx = await prepareContext({
      messages: msgs,
      provider: p,
      saveSummary: (s) => saved.push(s),
    });
    // One summarize call over messages 0..21 (all but last 8).
    expect(p.generateTurn).toHaveBeenCalledTimes(1);
    const sent = p.calls[0].messages[0].content;
    expect(sent).toContain("msg 0");
    expect(sent).toContain("msg 21");
    expect(sent).not.toContain("msg 22");
    expect(ctx.messages).toHaveLength(CONTEXT_LIMITS.tailKeep);
    expect(ctx.messages[0].content).toBe(msgs[22].content);
    expect(ctx.contextNote).toBe("[Earlier in this conversation]\nBRIEF");
    expect(saved).toEqual([{ text: "BRIEF", upToSeq: 21 }]);
  });

  it("reuses the cached summary at the same boundary — no provider call", async () => {
    const p = provider();
    const ctx = await prepareContext({
      messages: Array.from({ length: 30 }, (_, i) => mk(i)),
      provider: p,
      cached: { text: "OLD BRIEF", upToSeq: 21 },
    });
    expect(p.generateTurn).not.toHaveBeenCalled();
    expect(ctx.contextNote).toBe("[Earlier in this conversation]\nOLD BRIEF");
  });

  it("folds only the delta into an existing summary", async () => {
    const p = provider(async () => "BRIEF v2");
    const saved: any[] = [];
    const msgs = Array.from({ length: 34 }, (_, i) => mk(i));
    const ctx = await prepareContext({
      messages: msgs,
      provider: p,
      cached: { text: "BRIEF v1", upToSeq: 21 },
      saveSummary: (s) => saved.push(s),
    });
    const sent = p.calls[0].messages[0].content;
    expect(sent).toContain("BRIEF v1");
    expect(sent).toContain("msg 22"); // delta only…
    expect(sent).toContain("msg 25");
    expect(sent).not.toContain("msg 10"); // …not a full rewrite
    expect(saved).toEqual([{ text: "BRIEF v2", upToSeq: 25 }]);
    expect(ctx.messages[0].content).toBe(msgs[26].content);
  });

  it("survives a failed summarize call without killing the run", async () => {
    const p = provider(async () => {
      throw new Error("provider down");
    });
    const ctx = await prepareContext({
      messages: Array.from({ length: 30 }, (_, i) => mk(i)),
      provider: p,
    });
    expect(ctx.messages).toHaveLength(CONTEXT_LIMITS.tailKeep);
    expect(ctx.contextNote).toBeUndefined();
  });

  it("compactNow summarizes everything but the tail and persists the summary", async () => {
    const p = provider();
    const saved: any[] = [];
    const summary = await compactNow({
      messages: Array.from({ length: 12 }, (_, i) => mk(i)),
      provider: p,
      saveSummary: (s) => saved.push(s),
    });
    expect(p.calls).toHaveLength(1);
    expect(summary?.upToSeq).toBe(7); // all but last 4 (keepTail default)
    expect(saved).toEqual([{ text: "BRIEF", upToSeq: 7 }]);
  });

  it("compactNow folds new turns into a cached summary and skips short histories", async () => {
    const p = provider();
    const s = await compactNow({
      messages: Array.from({ length: 8 }, (_, i) => mk(i)),
      provider: p,
      cached: { text: "OLD", upToSeq: 2 },
    });
    // older = all but last 4 (msgs 0..3); delta after upToSeq 2 = msg 3 only
    const sent = p.calls[0].messages.at(-1).content;
    expect(sent).toContain("OLD");
    expect(sent).toContain("msg 3");
    expect(sent).not.toContain("msg 4");
    expect(s?.text).toBe("BRIEF");
    expect(s?.upToSeq).toBe(3);

    const p2 = provider();
    const s2 = await compactNow({ messages: Array.from({ length: 4 }, (_, i) => mk(i)), provider: p2 });
    expect(p2.calls).toHaveLength(0);
    expect(s2).toBeUndefined();
  });
});

describe("defaultContextSize", () => {
  it("is RAM-aware: 32K on ≥24 GB, 16K on ≥16 GB, 8K below", () => {
    const gb = os.totalmem() / 1024 ** 3;
    const expected = gb >= 24 ? 32768 : gb >= 16 ? 16384 : 8192;
    expect(defaultContextSize()).toBe(expected);
  });
});
