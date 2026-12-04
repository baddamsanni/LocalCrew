import type { ChatMessage } from "./engine.js";
import type { LLMProvider } from "./providers/types.js";
import type { RollingSummary, SessionMessage } from "./workspace/store.js";

export const CONTEXT_LIMITS = {
  /** Estimated-token ceiling before older turns get compacted. */
  maxEstTokens: 6000,
  /** Message-count ceiling before older turns get compacted. */
  maxMessages: 24,
  /** Verbatim tail always sent to the model. */
  tailKeep: 8,
} as const;

const MAX_SUMMARY_TOKENS = 384;

const SUMMARIZE_SYSTEM =
  "You condense chat history for a follow-up model that cannot see the original messages. " +
  "Write a compact factual brief (under 150 words) preserving the user's goals, decisions made, " +
  "names/files/details mentioned, and anything the next reply must honor. No preamble — output the brief only.";

/** Rough token estimate (~4 chars/token + per-message overhead). */
export function estimateTokens(msgs: Array<{ content: string }>): number {
  let chars = 0;
  for (const m of msgs) chars += m.content.length + 16;
  return Math.ceil(chars / 4);
}

export function needsCompaction(msgs: SessionMessage[]): boolean {
  const text = msgs.filter((m) => m.kind !== "note");
  return text.length > CONTEXT_LIMITS.maxMessages || estimateTokens(text) > CONTEXT_LIMITS.maxEstTokens;
}

/**
 * Prepare the provider-agnostic replay context for a run.
 *
 * Under the budget the full normalized history replays verbatim — a brain
 * switch costs zero extra calls. Over budget, turns older than the last
 * `tailKeep` fold into a cached rolling summary (incrementally — only the
 * delta is re-summarized) and the caller gets `contextNote` to merge into
 * the system prompt: [systemPrompt + summary + last 8 verbatim].
 */
export async function prepareContext(opts: {
  /** Prior session turns (already excludes the current prompt). */
  messages: SessionMessage[];
  provider: LLMProvider;
  cached?: RollingSummary;
  saveSummary?: (s: RollingSummary) => void;
}): Promise<{ messages: ChatMessage[]; contextNote?: string }> {
  const msgs = opts.messages.filter((m) => m.kind !== "note");
  if (!needsCompaction(msgs)) {
    return { messages: msgs.map(({ role, content }) => ({ role, content })) };
  }

  const tail = msgs.slice(-CONTEXT_LIMITS.tailKeep);
  const older = msgs.slice(0, -CONTEXT_LIMITS.tailKeep);

  const summary = await summarize({ older, provider: opts.provider, cached: opts.cached });
  if (summary) opts.saveSummary?.(summary);

  return {
    messages: tail.map(({ role, content }) => ({ role, content })),
    contextNote: summary?.text ? `[Earlier in this conversation]\n${summary.text}` : undefined,
  };
}

const seqOf = (m: SessionMessage, i: number) => m.seq ?? i;

/** Fold turns older than the tail into the cached brief — delta-only. */
async function summarize(opts: {
  older: SessionMessage[];
  provider: LLMProvider;
  cached?: RollingSummary;
}): Promise<RollingSummary | undefined> {
  const boundarySeq = seqOf(opts.older[opts.older.length - 1], opts.older.length - 1);
  let text = opts.cached?.text ?? "";
  if (opts.cached && opts.cached.upToSeq === boundarySeq) return opts.cached;

  const delta = opts.older.filter((m, i) => seqOf(m, i) > (opts.cached?.upToSeq ?? -1));
  const transcript = delta
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n\n");
  const source = text
    ? `Existing brief:\n${text}\n\nNew turns to fold in:\n${transcript}`
    : transcript;
  try {
    const fresh = (
      await opts.provider.generateTurn({
        systemPrompt: SUMMARIZE_SYSTEM,
        messages: [{ role: "user", content: source }],
        maxTokens: MAX_SUMMARY_TOKENS,
      })
    ).trim();
    if (fresh) text = fresh;
  } catch {
    // Summarization failed — keep the cached brief (or none).
  }
  return text ? { text, upToSeq: boundarySeq } : undefined;
}

/**
 * Manual "Compact" action (Cursor/Devin-style): summarize everything except
 * the last `keepTail` turns into the session's rolling summary right now.
 */
export async function compactNow(opts: {
  messages: SessionMessage[];
  provider: LLMProvider;
  cached?: RollingSummary;
  keepTail?: number;
  saveSummary?: (s: RollingSummary) => void;
}): Promise<RollingSummary | undefined> {
  const msgs = opts.messages.filter((m) => m.kind !== "note");
  const keep = opts.keepTail ?? 4;
  if (msgs.length <= keep) return opts.cached;
  const summary = await summarize({
    older: msgs.slice(0, -keep),
    provider: opts.provider,
    cached: opts.cached,
  });
  if (summary) opts.saveSummary?.(summary);
  return summary;
}
