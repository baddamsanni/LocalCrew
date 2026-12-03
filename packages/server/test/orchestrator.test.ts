import { describe, expect, it } from "vitest";
import { runChat, type CrewEvent, type SubagentArtifact } from "../src/orchestrator/orchestrator.js";
import type { Mode } from "../src/orchestrator/prompts.js";
import type { LLMProvider, TurnOptions } from "../src/providers/types.js";

/** Deterministic fake brain — routes canned replies by prompt content. */
class FakeProvider implements LLMProvider {
  id = "local" as const;
  label = "Fake";
  modelName = "fake-model";

  constructor(private planJson: string | null) {}

  isReady = () => true;
  readyHint = () => undefined;

  async generateTurn(opts: TurnOptions): Promise<string> {
    const sys = opts.systemPrompt;
    const out = sys.includes("ONLY a JSON object")
      ? (this.planJson ?? "not json")
      : sys.includes("polished deliverable")
        ? "POLISHED: verified final artifact"
        : sys.includes("Architect/Planner")
          ? "SPEC: outline + risks"
          : sys.includes("Executor/Maker")
            ? "DRAFT: core artifact"
            : sys.includes("step by step")
              ? "AGENT: direct answer"
              : "QA: hi there! how can I help";
    if (opts.onToken) for (const ch of out.split(" ")) opts.onToken(ch + " ");
    return out;
  }
}

const GOOD_PLAN = JSON.stringify({
  needsClarification: false,
  title: "Launch landing page",
  tags: ["web"],
  subtasks: [
    { subagent: "architect", title: "Map structure" },
    { subagent: "executor", title: "Write copy" },
    { subagent: "reviewer", title: "Polish" },
  ],
});

const CLARIFY_PLAN = JSON.stringify({ needsClarification: true, question: "Which audience?", title: "", subtasks: [] });

function harness(provider: LLMProvider, mode: Mode = "builder") {
  const events: CrewEvent[] = [];
  const messages: Array<{ agent: string; content: string }> = [];
  const artifacts: SubagentArtifact[] = [];
  const run = (prompt = "build a landing page") =>
    runChat({
      sessionId: "s1",
      taskId: 1,
      prompt,
      mode,
      history: [],
      provider,
      emit: (e) => events.push(e),
      recordMessage: (agent, content) => messages.push({ agent, content }),
      recordArtifact: (a) => artifacts.push(a),
    });
  return { events, messages, artifacts, run };
}

describe("runChat — qa mode", () => {
  it("runs a single conversational turn, no sub-agents, no task plumbing", async () => {
    const { events, messages, artifacts, run } = harness(new FakeProvider(GOOD_PLAN), "qa");
    const result = await run("hi");

    expect(result.outcome).toBe("completed");
    expect(result.final).toContain("QA: hi there!");
    expect(messages.map((m) => m.agent)).toEqual(["assistant"]);
    expect(artifacts).toHaveLength(0);
    expect(events.some((e) => e.type.startsWith("subagent"))).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "completed" });
  });
});

describe("runChat — agent mode", () => {
  it("runs one structured turn and records the answer", async () => {
    const { events, messages, run } = harness(new FakeProvider(GOOD_PLAN), "agent");
    const result = await run("draft a tagline");

    expect(result.outcome).toBe("completed");
    expect(result.final).toContain("AGENT: direct answer");
    expect(messages).toHaveLength(1);
    expect(events.filter((e) => e.type === "agent:token").length).toBeGreaterThan(0);
  });
});

describe("runChat — builder mode", () => {
  it("dispatches architect → executor → reviewer with streamed artifacts", async () => {
    const { events, messages, artifacts, run } = harness(new FakeProvider(GOOD_PLAN));
    const result = await run();

    expect(result.outcome).toBe("completed");
    expect(result.deliverable).toContain("POLISHED");

    // Assignment header events precede chunks; all 3 sub-agents done.
    const assigned = events.filter((e) => e.type === "subagent_assigned").map((e) => (e as { subagent: string }).subagent);
    expect(assigned).toEqual(["architect", "executor", "reviewer"]);
    const done = events.filter((e) => e.type === "subagent_done").map((e) => (e as { subagent: string }).subagent);
    expect(done).toEqual(["architect", "executor", "reviewer"]);
    expect(events.filter((e) => e.type === "subagent_chunk" && (e as { subagent: string }).subagent === "executor").length).toBeGreaterThan(0);

    // Artifacts persisted in order; main chat gets one final deliverable.
    expect(artifacts.map((a) => a.name)).toEqual(["architect", "executor", "reviewer"]);
    expect(messages.map((m) => m.agent)).toEqual(["builder"]);

    // Progress pills emitted.
    const statuses = events.filter((e) => e.type === "run:status").map((e) => (e as { label: string }).label);
    expect(statuses[0]).toContain("breaking down");
    expect(statuses.some((s) => s.includes("assigning"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "completed" });
  });

  it("stops early with a clarifying question", async () => {
    const { events, messages, artifacts, run } = harness(new FakeProvider(CLARIFY_PLAN));
    const result = await run();

    expect(result.outcome).toBe("clarify");
    expect(result.final).toBe("Which audience?");
    expect(messages).toHaveLength(1);
    expect(artifacts).toHaveLength(0);
    expect(events.some((e) => e.type.startsWith("subagent"))).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "clarify" });
  });

  it("falls back to the canonical 3-way split on non-JSON plans", async () => {
    const { artifacts, run } = harness(new FakeProvider(null));
    const result = await run("write a poem about coffee");
    expect(result.outcome).toBe("completed");
    expect(artifacts.map((a) => a.name)).toEqual(["architect", "executor", "reviewer"]);
  });

  it("errors cleanly when the provider is not ready", async () => {
    const p = new FakeProvider(GOOD_PLAN);
    p.isReady = () => false;
    p.readyHint = () => "no key";
    const { events, run } = harness(p);
    const result = await run();
    expect(result.outcome).toBe("error");
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "error" });
  });
});
