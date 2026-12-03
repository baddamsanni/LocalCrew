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

describe("runChat — intent guardrails", () => {
  it.each(["hi", "hello!", "hi can you edit a pdf file?", "ok can you help me?", "can you edit a pdf file?", "what can you do?"])(
    "answers '%s' conversationally in builder mode — no sub-agents, no note",
    async (prompt) => {
      const { events, messages, artifacts, run } = harness(new FakeProvider(GOOD_PLAN), "builder");
      const result = await run(prompt);

      expect(result.outcome).toBe("completed");
      expect(result.conversational).toBe(true);
      expect(result.final).toContain("QA:");
      expect(messages.map((m) => m.agent)).toEqual(["assistant"]);
      expect(artifacts).toHaveLength(0);
      expect(events.some((e) => e.type.startsWith("subagent"))).toBe(false);
    },
  );

  it("treats capability questions as conversational in agent mode too", async () => {
    const { artifacts, run } = harness(new FakeProvider(GOOD_PLAN), "agent");
    const result = await run("can you edit a pdf file?");
    expect(result.conversational).toBe(true);
    expect(result.final).toContain("QA:");
    expect(artifacts).toHaveLength(0);
  });

  it("honors the model's own chat intent in the plan JSON", async () => {
    const chatPlan = JSON.stringify({ intent: "chat", needsClarification: false, title: "", tags: [], subtasks: [] });
    const { artifacts, run } = harness(new FakeProvider(chatPlan), "builder");
    const result = await run("tell me something interesting");
    expect(result.conversational).toBe(true);
    expect(artifacts).toHaveLength(0);
  });

  it("does not flag imperative build prompts as conversational", async () => {
    const { artifacts, run } = harness(new FakeProvider(GOOD_PLAN), "builder");
    const result = await run("create a launch checklist for a coffee subscription");
    expect(result.conversational).toBeUndefined();
    expect(artifacts.map((a) => a.name)).toEqual(["architect", "executor", "reviewer"]);
  });
});

describe("runChat — empty sub-agent output", () => {
  it("surfaces an error instead of marking an empty response Done", async () => {
    class EmptyExecutor extends FakeProvider {
      async generateTurn(opts: Parameters<FakeProvider["generateTurn"]>[0]): Promise<string> {
        if (opts.systemPrompt.includes("Executor/Maker")) return "  ";
        return super.generateTurn(opts);
      }
    }
    const { events, run } = harness(new EmptyExecutor(GOOD_PLAN));
    const result = await run();
    expect(result.outcome).toBe("error");
    expect(result.error).toContain("Executor");
    // Executor never gets a done event.
    expect(events.some((e) => e.type === "subagent_done" && (e as { subagent: string }).subagent === "executor")).toBe(false);
  });
});
