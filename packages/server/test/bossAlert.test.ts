import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBossAlert, classifyStop, looksPremature, StallWatchdog } from "../src/stopWatchdog.js";
import { buildServer, type BuildResult } from "../src/app.js";

// ---------------------------------------------------------------------------
// 1. classifyStop — pure unit matrix
// ---------------------------------------------------------------------------

describe("classifyStop", () => {
  it("completed normal finish → completed", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "eog" }, finalText: "all done" })).toBe("completed");
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "stop" }, finalText: "answer" })).toBe("completed");
  });

  it("user abort beats everything → user_stopped", () => {
    expect(
      classifyStop({ userAborted: true, outcome: "error", errorMessage: "boom", finish: { finish: "maxTokens" }, finalText: "" }),
    ).toBe("user_stopped");
  });

  it("provider maxTokens/length → max_tokens", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "maxTokens" }, finalText: "partial" })).toBe("max_tokens");
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "length" }, finalText: "partial" })).toBe("max_tokens");
  });

  it("stall fires before abort classification but after user abort", () => {
    expect(classifyStop({ userAborted: false, stalled: true, outcome: "error", finalText: "" })).toBe("stream_timeout_or_stall");
    // user abort still wins over stall (user pressed stop during the silence)
    expect(classifyStop({ userAborted: true, stalled: true, outcome: "error", finalText: "" })).toBe("user_stopped");
  });

  it("error messages classify into context_full vs engine_error", () => {
    expect(classifyStop({ userAborted: false, outcome: "error", errorMessage: "maximum context length exceeded", finalText: "" })).toBe("context_full");
    expect(classifyStop({ userAborted: false, outcome: "error", errorMessage: "ggml-metal: failed to allocate buffer", finalText: "" })).toBe("engine_error");
    expect(classifyStop({ userAborted: false, outcome: "error", finish: { finish: "error", httpStatus: 429 }, finalText: "" })).toBe("engine_error");
    expect(classifyStop({ userAborted: false, outcome: "error", finish: { finish: "error", httpStatus: 503 }, finalText: "" })).toBe("engine_error");
  });

  it("empty output with completed outcome → premature_stop even when finish is clean", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "eog" }, finalText: "" })).toBe("premature_stop");
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "stop" }, finalText: "   " })).toBe("premature_stop");
  });

  it("truncated shapes → premature_stop when finish unknown", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", finalText: "here is code:\n```ts\nconst x = 1;" })).toBe("premature_stop");
    expect(classifyStop({ userAborted: false, outcome: "completed", finalText: "<<tool:read_local_file" })).toBe("premature_stop");
  });

  it("budget/step + tool flags beat shape heuristics", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", hitBudgetOrStepLimit: true, finalText: "x" })).toBe("budget_or_step_limit");
    expect(classifyStop({ userAborted: false, outcome: undefined, toolOrVerifyFailed: true, finalText: "x" })).toBe("tool_or_verify_failed");
  });

  it("saturated context ratio → context_full", () => {
    expect(classifyStop({ userAborted: false, outcome: "completed", finish: { finish: "eog" }, finalText: "done but squeezed", contextRatio: 0.99 })).toBe("context_full");
  });
});

describe("looksPremature", () => {
  it("detects unclosed fences, dangling json, tool fragments, empty", () => {
    expect(looksPremature("")).toBe(true);
    expect(looksPremature("```ts\ncode without end")).toBe(true);
    expect(looksPremature("<<tool:web_search")).toBe(true);
    expect(looksPremature("The answer is 42.")).toBe(false);
    expect(looksPremature("```ts\nx\n```\ndone")).toBe(false);
  });
});

describe("buildBossAlert", () => {
  it("max_tokens alert carries headline, actions, and the cap", () => {
    const a = buildBossAlert("max_tokens", { modelId: "local:Gemma 4", maxTokens: 2048, tokensUsed: 2048 });
    expect(a.headline).toContain("Boss");
    expect(a.headline).toContain("2,048");
    expect(a.suggestedActions).toContain("continue");
    expect(a.severity).toBe("warning");
  });

  it("every non-clean reason produces a Boss headline + at least one action", () => {
    for (const r of ["context_full", "premature_stop", "tool_or_verify_failed", "budget_or_step_limit", "stream_timeout_or_stall", "engine_error"] as const) {
      const a = buildBossAlert(r, { modelId: "m" });
      expect(a.headline, r).toMatch(/^Boss/);
      expect(a.suggestedActions.length, r).toBeGreaterThan(0);
      expect(a.stopReason).toBe(r);
    }
    expect(buildBossAlert("stream_timeout_or_stall", {}).severity).toBe("error");
    expect(buildBossAlert("engine_error", {}).severity).toBe("error");
  });
});

describe("StallWatchdog", () => {
  it("fires once after stallMs of silence", async () => {
    vi.useFakeTimers();
    try {
      let fired = 0;
      const dog = new StallWatchdog({ stallMs: 100, checkMs: 20, onStall: () => fired++ });
      dog.start();
      await vi.advanceTimersByTimeAsync(250);
      expect(fired).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(fired).toBe(1); // once only
      dog.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("beats reset the clock — no fire while active", async () => {
    vi.useFakeTimers();
    try {
      let fired = 0;
      const dog = new StallWatchdog({ stallMs: 100, checkMs: 20, onStall: () => fired++ });
      dog.start();
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(80);
        dog.beat();
      }
      expect(fired).toBe(0);
      await vi.advanceTimersByTimeAsync(150);
      expect(fired).toBe(1);
      dog.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Integration — /api/chat/stream end-to-end with a stubbed cloud brain
// ---------------------------------------------------------------------------

/** Build an OpenAI-style SSE response body for the stubbed fetch. */
function sseBody(chunks: Array<{ content?: string; finish?: string | null }>): string {
  return (
    chunks
      .map((c) => `data: ${JSON.stringify({ choices: [{ delta: c.content ? { content: c.content } : {}, finish_reason: c.finish ?? null }] })}\n\n`)
      .join("") + "data: [DONE]\n\n"
  );
}

/** A stream that errors out when the abort signal fires — mimics real fetch abort semantics. */
function abortAwareStream(signal: AbortSignal | undefined, onStart?: (c: ReadableStreamDefaultController<Uint8Array>, enqueue: (s: string) => void) => void): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        const enqueue = (s: string) => {
          try {
            controller.enqueue(enc.encode(s));
          } catch {
            /* closed */
          }
        };
        const kill = () => {
          try {
            controller.error(new Error("The operation was aborted"));
          } catch {
            /* already closed */
          }
        };
        if (signal?.aborted) kill();
        else signal?.addEventListener("abort", kill, { once: true });
        onStart?.(controller, enqueue);
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function sseResponse(body: string): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** Parse `event: X\ndata: {...}` frames out of the raw SSE payload. */
function parseFrames(payload: string): Array<{ event: string; data: Record<string, unknown> }> {
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of payload.split("\n\n")) {
    const ev = block.match(/^event: (\S+)/m)?.[1];
    const dataLine = block.match(/^data: (.+)$/m)?.[1];
    if (ev && dataLine) {
      try {
        out.push({ event: ev, data: JSON.parse(dataLine) });
      } catch {
        /* heartbeats/comments carry no data */
      }
    }
  }
  return out;
}

describe("boss_alert integration — /api/chat/stream", () => {
  let dir: string;
  let server: BuildResult;
  let port = 0;
  const realFetch = globalThis.fetch;
  let mockResponder: (signal?: AbortSignal) => Promise<Response> | Response;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-boss-"));
    server = await buildServer({
      homeDir: path.join(dir, "home"),
      dbPath: path.join(dir, "app.db"),
      modelsDir: path.join(dir, "models"),
      stallMs: 300,
      heartbeatMs: 40,
    });
    // Activate the cloud brain with a fake key — isReady() only checks presence.
    server.providers.configureOpenRouter({ apiKey: "sk-test", model: "test/model", baseUrl: "https://api.openrouter.ai/v1" });
    server.providers.setActive("openrouter");
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const addr = server.app.server.address();
    port = typeof addr === "object" && addr ? addr.port : 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/chat/completions")) return Promise.resolve(mockResponder((init?.signal as AbortSignal) ?? undefined)) as Promise<Response>;
      return realFetch(input as never, init as never);
    }) as typeof fetch;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await server.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const streamOnce = async (prompt: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, mode: "qa" }),
    });
    const raw = await res.text();
    return { statusCode: res.status, frames: parseFrames(raw), raw };
  };

  it("max_tokens finish emits boss_alert with accurate reason + actions", async () => {
    mockResponder = () =>
      sseResponse(
        sseBody([
          { content: "The answer begins here and gets cut off mid-sente" },
          { finish: "length" },
        ]),
      );
    const { frames } = await streamOnce("explain quantum computing in detail");
    const alert = frames.find((f) => f.event === "boss_alert");
    expect(alert, "boss_alert frame present").toBeDefined();
    const a = (alert!.data as { alert: { stopReason: string; suggestedActions: string[]; headline: string } }).alert;
    expect(a.stopReason).toBe("max_tokens");
    expect(a.suggestedActions).toContain("continue");
    expect(a.headline).toMatch(/^Boss/);
  });

  it("clean finish emits NO boss_alert", async () => {
    mockResponder = () => sseResponse(sseBody([{ content: "Hi there — all good." }, { finish: "stop" }]));
    const { frames } = await streamOnce("hello");
    expect(frames.some((f) => f.event === "boss_alert")).toBe(false);
    expect(frames.some((f) => f.event === "run:done")).toBe(true);
  });

  it("empty completion emits premature_stop alert", async () => {
    mockResponder = () => sseResponse(sseBody([{ finish: "stop" }]));
    const { frames } = await streamOnce("say something");
    const alert = frames.find((f) => f.event === "boss_alert");
    expect(alert).toBeDefined();
    expect((alert!.data as { alert: { stopReason: string } }).alert.stopReason).toBe("premature_stop");
  });

  it("cloud HTTP 500 emits engine_error alert", async () => {
    mockResponder = () => new Response("internal server error", { status: 500 });
    const { frames } = await streamOnce("do work");
    const alert = frames.find((f) => f.event === "boss_alert");
    expect(alert).toBeDefined();
    const a = (alert!.data as { alert: { stopReason: string; severity: string } }).alert;
    expect(a.stopReason).toBe("engine_error");
    expect(a.severity).toBe("error");
  });

  it("stream emits SSE heartbeat comments during generation", async () => {
    // slow stream: chunks arrive spaced beyond the 40ms test heartbeat
    mockResponder = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "slow" }, finish_reason: null }] })}\n\n`));
            await new Promise((r) => setTimeout(r, 150));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const { raw } = await streamOnce("slow test");
    expect(raw).toContain(": heartbeat");
  });

  it("stall watchdog aborts a hung stream and alerts stream_timeout_or_stall", async () => {
    // stream opens but never produces a single chunk — stallMs=300 in test config
    mockResponder = (signal) => abortAwareStream(signal); // never enqueues — the watchdog must kill it
    const { frames } = await streamOnce("hang test");
    const alert = frames.find((f) => f.event === "boss_alert");
    expect(alert).toBeDefined();
    expect((alert!.data as { alert: { stopReason: string } }).alert.stopReason).toBe("stream_timeout_or_stall");
  }, 15_000);

  it("user_stopped does NOT raise a boss alert", async () => {
    // hanging stream, genuine client abort mid-flight — must classify user_stopped, no alert
    mockResponder = (signal) =>
      abortAwareStream(signal, (_c, enqueue) => {
        enqueue(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
      });
    const controller = new AbortController();
    const resP = fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "abort me", mode: "qa" }),
      signal: controller.signal,
    });
    const res = await resP;
    expect(res.status).toBe(200);
    // read until first chunk arrives, then abort like the Stop button does
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.read().catch(() => {});
    // give the server a beat to finalize + persist the session message
    await new Promise((r) => setTimeout(r, 700));
    const sessions = server.workspace.listSessions();
    const full = server.workspace.getSession(sessions[0].id)!;
    const assistant = full.messages.filter((m) => m.role === "assistant");
    const stopped = assistant.find((m) => m.stopReason === "user_stopped");
    expect(stopped, "aborted message classified user_stopped").toBeDefined();
    expect(stopped!.bossAlert, "user stop must never raise a boss alert").toBeFalsy();
    // server survives client aborts — subsequent streams still work
    mockResponder = () => sseResponse(sseBody([{ content: "still alive" }, { finish: "stop" }]));
    const after = await streamOnce("health");
    expect(after.frames.some((f) => f.event === "run:done")).toBe(true);
  }, 15_000);

  it("persists stopReason + bossAlert on the session message across reload", async () => {
    mockResponder = () => sseResponse(sseBody([{ content: "cut off" }, { finish: "length" }]));
    await streamOnce("persist check");
    const sessions = server.workspace.listSessions();
    const latest = sessions[0];
    expect(latest).toBeDefined();
    const full = server.workspace.getSession(latest.id)!;
    const assistant = full.messages.filter((m) => m.role === "assistant");
    const flagged = assistant.find((m) => m.stopReason === "max_tokens");
    expect(flagged, "message carries stopReason").toBeDefined();
    expect(flagged!.bossAlert?.stopReason).toBe("max_tokens");
    expect(flagged!.bossAlert?.suggestedActions).toContain("continue");
  });
});
