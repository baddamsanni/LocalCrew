import { describe, expect, it } from "vitest";
import { runCrew, type CrewEvent } from "../src/orchestrator/orchestrator.js";
import type { LLMProvider, TurnOptions } from "../src/providers/types.js";

/** Deterministic fake brain — routes canned replies by agent role. */
class FakeProvider implements LLMProvider {
  id = "local" as const;
  label = "Fake";
  modelName = "fake-model";
  calls: Array<{ system: string; tokens: string[] }> = [];

  constructor(private planJson: string | null) {}

  isReady = () => true;
  readyHint = () => undefined;

  async generateTurn(opts: TurnOptions): Promise<string> {
    const sys = opts.systemPrompt;
    let out: string;
    if (sys.includes("ONLY a JSON object")) {
      out = this.planJson ?? "not json at all";
    } else if (sys.includes("actual deliverable")) {
      out = "DELIVERABLE: the finished artifact";
    } else if (sys.includes("execution brief")) {
      out = "BRIEF: do the thing carefully";
    } else {
      out = "FINAL: here is your answer";
    }
    this.calls.push({ system: sys.slice(0, 40), tokens: [] });
    // Simulate token streaming.
    if (opts.onToken) for (const ch of out.split(" ")) opts.onToken(ch + " ");
    return out;
  }
}

const GOOD_PLAN = JSON.stringify({
  needsClarification: false,
  title: "Launch landing page",
  tags: ["web", "launch"],
  subtasks: [
    { title: "Outline structure", assignee: "strategist" },
    { title: "Write page copy", assignee: "builder" },
  ],
});

const CLARIFY_PLAN = JSON.stringify({
  needsClarification: true,
  question: "Which audience is this for?",
  title: "",
  subtasks: [],
});

function harness(provider: LLMProvider) {
  const events: CrewEvent[] = [];
  const messages: Array<{ agent: string; content: string }> = [];
  const run = (prompt = "build a landing page") =>
    runCrew({
      sessionId: "s1",
      taskId: 1,
      prompt,
      history: [],
      provider,
      emit: (e) => events.push(e),
      recordMessage: (agent, content) => messages.push({ agent, content }),
    });
  return { events, messages, run };
}

describe("runCrew state machine", () => {
  it("runs coordinator → strategist → builder → coordinator with handoffs", async () => {
    const { events, messages, run } = harness(new FakeProvider(GOOD_PLAN));
    const result = await run();

    expect(result.outcome).toBe("completed");
    expect(result.title).toBe("Launch landing page");
    expect(result.brief).toContain("BRIEF");
    expect(result.deliverable).toContain("DELIVERABLE");
    expect(result.final).toContain("FINAL");
    expect(result.agentsInvolved).toEqual(["coordinator", "strategist", "builder", "coordinator"].slice(0, 3));

    const handoffs = events.filter((e) => e.type === "agent:handoff");
    expect(handoffs.map((h) => `${h.from}->${h.to}`)).toEqual([
      "coordinator->strategist",
      "strategist->builder",
      "builder->coordinator",
    ]);

    // Token streaming happened for the streamed turns.
    expect(events.filter((e) => e.type === "agent:token" && e.agent === "strategist").length).toBeGreaterThan(0);
    expect(events.filter((e) => e.type === "agent:token" && e.agent === "builder").length).toBeGreaterThan(0);

    // Persisted messages: plan summary + 3 outputs.
    expect(messages.map((m) => m.agent)).toEqual(["coordinator", "strategist", "builder", "coordinator"]);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "completed" });
  });

  it("stops early with a clarifying question when info is missing", async () => {
    const { events, messages, run } = harness(new FakeProvider(CLARIFY_PLAN));
    const result = await run();

    expect(result.outcome).toBe("clarify");
    expect(result.final).toBe("Which audience is this for?");
    expect(result.agentsInvolved).toEqual(["coordinator"]);
    expect(events.filter((e) => e.type === "agent:handoff")).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain("Which audience");
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "clarify" });
  });

  it("falls back to a sensible plan when the coordinator returns non-JSON", async () => {
    const { run } = harness(new FakeProvider(null));
    const result = await run("write me a poem about coffee");
    expect(result.outcome).toBe("completed");
    expect(result.plan?.subtasks.length).toBeGreaterThan(0);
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
