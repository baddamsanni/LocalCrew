/**
 * stopWatchdog.ts — universal stop-reason classifier + stall watchdog.
 *
 * Every model turn (local GGUF or cloud API) ends for a reason. This module
 * turns raw evidence (provider finish metadata, token counts, errors, output
 * shape) into a typed `stopReason` and a user-facing "Boss Alert" so a run
 * NEVER stops silently.
 */

export type StopReason =
  | "completed"
  | "user_stopped"
  | "max_tokens"
  | "context_full"
  | "premature_stop"
  | "tool_or_verify_failed"
  | "budget_or_step_limit"
  | "stream_timeout_or_stall"
  | "engine_error";

export type AlertSeverity = "warning" | "error";

export interface BossAlert {
  messageId?: string;
  modelId?: string;
  stopReason: StopReason;
  severity: AlertSeverity;
  headline: string;
  detail: string;
  suggestedActions: Array<"continue" | "retry" | "compact_and_retry">;
  tokensUsed?: number;
  maxTokens?: number;
  ts: string;
}

/** Ground-truth finish metadata reported by a provider after one turn. */
export interface TurnFinishMeta {
  /** node-llama-cpp / OpenAI finish reason, normalized. */
  finish?: "eog" | "maxTokens" | "length" | "abort" | "stop" | "tool_calls" | "content_filter" | "error" | "unknown";
  completionTokens?: number;
  errorMessage?: string;
  httpStatus?: number;
}

/** Evidence collected across a whole run (possibly several turns). */
export interface RunEvidence {
  /** The abort signal fired (Stop button / disconnect). */
  userAborted: boolean;
  /** The run threw / the final outcome reported by the orchestrator. */
  outcome?: "completed" | "clarify" | "error" | "paused";
  errorMessage?: string;
  /** Finish metadata of the LAST model turn, if the provider reported any. */
  finish?: TurnFinishMeta;
  /** The final assistant text produced in this run. */
  finalText?: string;
  /** Configured maxTokens cap for the run. */
  maxTokens?: number;
  /** Token budget or step cap was hit (builder/maxTurns). */
  hitBudgetOrStepLimit?: boolean;
  /** A tool errored, an approval was denied, or the verify gate failed. */
  toolOrVerifyFailed?: boolean;
  /** The stall watchdog fired before the run ended. */
  stalled?: boolean;
  /** Context usage estimate 0..1 for the final turn, when known. */
  contextRatio?: number;
}

const fmtN = (n: number) => n.toLocaleString("en-US");

/** True when text looks cut off mid-generation: unclosed fence, dangling JSON, trailing comma/colon. */
export function looksPremature(text: string): boolean {
  const t = text.trimEnd();
  if (!t) return true; // empty output is always premature when the run produced nothing else
  const fences = (t.match(/```/g) ?? []).length;
  if (fences % 2 === 1) return true;
  // dangling open JSON/object at the tail
  const tail = t.slice(-400);
  const opens = (tail.match(/[{[]/g) ?? []).length;
  const closes = (tail.match(/[}\]]/g) ?? []).length;
  if (opens - closes >= 2 && /[{[,:"]\s*$/.test(tail)) return true;
  // ends mid-word-with-colon or mid-marker (tool call fragment)
  if (/<<tool:[^>]{0,120}$/.test(tail)) return true;
  if (/[,:;=]\s*$/.test(t) && t.length > 40) return true;
  return false;
}

const isOomOrMetal = (msg: string) =>
  /out of memory|oom|metal|ggml-metal|vk_mem|cuda.*memory|failed to allocate|insufficient memory/i.test(msg);
const isRateOrServer = (status?: number) => status !== undefined && (status === 429 || status >= 500);
const isContextErr = (msg: string) => /context (window|size|length)|n_ctx|too many tokens|maximum context|context shift/i.test(msg);

/** Classify a run's terminal state into exactly one StopReason. Precedence matters:
 *  user aborts and stalls beat everything; explicit budget/step and tool flags beat
 *  shape heuristics; provider metadata beats text heuristics. */
export function classifyStop(ev: RunEvidence): StopReason {
  if (ev.userAborted) return "user_stopped";
  if (ev.stalled) return "stream_timeout_or_stall";

  const err = ev.errorMessage ?? ev.finish?.errorMessage ?? "";
  if (err) {
    if (isContextErr(err)) return "context_full";
    return "engine_error";
  }
  if (isRateOrServer(ev.finish?.httpStatus)) return "engine_error";

  if (ev.hitBudgetOrStepLimit) return "budget_or_step_limit";
  if (ev.toolOrVerifyFailed) return "tool_or_verify_failed";

  const fin = ev.finish?.finish;
  if (fin === "maxTokens" || fin === "length") return "max_tokens";
  if (fin === "error") return "engine_error";
  if (fin === "abort") return "user_stopped";

  if (ev.outcome === "error") return "engine_error";
  if (ev.outcome === "paused") return "budget_or_step_limit";

  // Shape heuristics. Empty visible output is ALWAYS premature (a normal turn
  // records at least one assistant message); truncation shape only applies
  // when the provider didn't report a clean finish.
  const text = ev.finalText ?? "";
  if (!text.trim() && ev.outcome === "completed") return "premature_stop";
  if ((fin === undefined || fin === "unknown") && looksPremature(text)) return "premature_stop";
  if ((ev.contextRatio ?? 0) >= 0.98) return "context_full";
  return "completed";
}

/** Build the user-facing Boss Alert payload for a non-clean stop. */
export function buildBossAlert(
  reason: StopReason,
  ctx: { modelId?: string; tokensUsed?: number; maxTokens?: number; errorMessage?: string; messageId?: string },
): BossAlert {
  const base = {
    stopReason: reason,
    modelId: ctx.modelId,
    messageId: ctx.messageId,
    tokensUsed: ctx.tokensUsed,
    maxTokens: ctx.maxTokens,
    ts: new Date().toISOString(),
  };
  switch (reason) {
    case "max_tokens":
      return {
        ...base,
        severity: "warning",
        headline: `Boss, I had to stop — hit the max token limit${ctx.maxTokens ? ` (${fmtN(ctx.maxTokens)})` : ""}.`,
        detail: "The response was cut off before finishing. You can continue from here or raise Max Tokens in the Gear (⚙) menu.",
        suggestedActions: ["continue", "retry"],
      };
    case "context_full":
      return {
        ...base,
        severity: "warning",
        headline: "Boss, I ran out of context window — the conversation got too long for this model.",
        detail: "The prompt plus history exceeded what fits in memory. Compact the context and retry, or start a fresh chat.",
        suggestedActions: ["compact_and_retry", "retry"],
      };
    case "premature_stop":
      return {
        ...base,
        severity: "warning",
        headline: "Boss, I stopped mid-thought — the reply looks cut off.",
        detail: "The model produced an incomplete or empty response (unclosed code/JSON or no output at all). This is usually the small local model losing the thread — continuing usually finishes the job.",
        suggestedActions: ["continue", "retry"],
      };
    case "tool_or_verify_failed":
      return {
        ...base,
        severity: "warning",
        headline: "Boss, I stopped because a tool or verification step failed.",
        detail: ctx.errorMessage
          ? `The blocking failure: ${ctx.errorMessage.slice(0, 240)}. Fix the issue or retry the turn.`
          : "A required tool call errored, an approval was declined, or the verification gate rejected the work. Inspect the step timeline, then retry.",
        suggestedActions: ["retry"],
      };
    case "budget_or_step_limit":
      return {
        ...base,
        severity: "warning",
        headline: "Boss, I hit the budget/step limit for this mission and paused.",
        detail: "The mission ran out of its token budget or step allowance before completing. Raise the budget (Builder composer) or resume the board to continue.",
        suggestedActions: ["continue", "retry"],
      };
    case "stream_timeout_or_stall":
      return {
        ...base,
        severity: "error",
        headline: "Boss, the model stalled — no output for over 30 seconds.",
        detail: "The stream went silent mid-run (model hang, Metal/GPU stall, or a dead network connection to the cloud API). Retrying is usually safe.",
        suggestedActions: ["retry"],
      };
    case "engine_error":
      return {
        ...base,
        severity: "error",
        headline: "Boss, the engine hit an error and the run died.",
        detail: ctx.errorMessage
          ? `Exact error: ${ctx.errorMessage.slice(0, 300)}. Check RAM pressure / the API key / rate limits, then retry.`
          : "The model crashed, ran out of memory, or the cloud API returned an error. Retry, or switch brain in Settings.",
        suggestedActions: ["retry", "compact_and_retry"],
      };
    default:
      return {
        ...base,
        severity: "warning",
        headline: "Boss, the run ended unexpectedly.",
        detail: "The stop reason could not be determined precisely — inspect the Thinking & Actions timeline.",
        suggestedActions: ["retry"],
      };
  }
}

/**
 * Live stall watchdog: callers punch `beat()` on every token/tool/status
 * heartbeat. If silence exceeds `stallMs` while armed, `onStall` fires once.
 * Cheap: a single interval, no per-beat timer allocation.
 */
export class StallWatchdog {
  private lastBeat = Date.now();
  private timer?: NodeJS.Timeout;
  private fired = false;
  private stopped = false;

  constructor(
    private opts: { stallMs?: number; onStall: () => void; checkMs?: number },
  ) {}

  get hasFired(): boolean {
    return this.fired;
  }

  beat(): void {
    this.lastBeat = Date.now();
  }

  start(): void {
    const checkMs = this.opts.checkMs ?? 2_000;
    const stallMs = this.opts.stallMs ?? 30_000;
    this.lastBeat = Date.now();
    this.timer = setInterval(() => {
      if (this.stopped || this.fired) return;
      if (Date.now() - this.lastBeat > stallMs) {
        this.fired = true;
        this.opts.onStall();
      }
    }, checkMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
