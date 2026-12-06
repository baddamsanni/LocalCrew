import { describe, expect, it } from "vitest";
import { runChat, type CrewEvent, type SubagentArtifact } from "../src/orchestrator/orchestrator.js";
import { BoardDb } from "../src/builder/boardDb.js";
import type { Mode } from "../src/orchestrator/prompts.js";
import type { LLMProvider, TurnOptions } from "../src/providers/types.js";

/** Deterministic fake brain — routes canned replies by prompt content. */
class FakeProvider implements LLMProvider {
  id = "local" as const;
  label = "Fake";
  modelName = "fake-model";

  constructor(
    private planJson: string | null,
    private opts: { work?: string; verdict?: string } = {},
  ) {}

  isReady = () => true;
  readyHint = () => undefined;

  async generateTurn(opts: TurnOptions): Promise<string> {
    const sys = opts.systemPrompt;
    const out = sys.includes("TEAM LEAD")
      ? (this.planJson ?? "not json")
      : sys.includes("Respond ONLY with the verdict JSON")
        ? (this.opts.verdict ?? '{"verdict":"pass","reason":"verified"}')
        : sys.includes('on mission "')
          ? (this.opts.work ?? "WORK: assignment done\nSUMMARY: completed the task")
          : sys.includes("step by step")
            ? "AGENT: direct answer"
            : "QA: hi there! how can I help";
    if (opts.onToken) for (const ch of out.split(" ")) opts.onToken(ch + " ");
    return out;
  }
}

const GOOD_PLAN = JSON.stringify({
  intent: "build",
  needsClarification: false,
  title: "Launch mission",
  constraints: ["keep it verifiable"],
  tasks: [
    { title: "Research the goal", assignee: "researcher" },
    { title: "Build the deliverable", assignee: "builder" },
    { title: "Verify the result", assignee: "reviewer" },
  ],
});

const CLARIFY_PLAN = JSON.stringify({
  intent: "build",
  needsClarification: true,
  question: "Which audience?",
  title: "",
  constraints: [],
  tasks: [],
});

function harness(provider: LLMProvider, mode: Mode = "builder") {
  const events: CrewEvent[] = [];
  const messages: Array<{ agent: string; content: string }> = [];
  const artifacts: SubagentArtifact[] = [];
  // Isolated in-memory board — never touches ~/.localcrew/board.db.
  const boardDb = new BoardDb(":memory:");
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
      builder: mode === "builder" ? { boardDb } : undefined,
    });
  return { events, messages, artifacts, boardDb, run };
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

describe("runChat — builder mode (board engine)", () => {
  it("runs a durable board mission: handoffs, teammate turns, verified done cards", async () => {
    const { events, messages, artifacts, boardDb, run } = harness(new FakeProvider(GOOD_PLAN));
    const result = await run();

    expect(result.outcome).toBe("completed");
    expect(result.missionId).toBeTruthy();
    expect(result.deliverable).toContain("completed the task");

    // Board events streamed: updates, handoffs, teammate output, verdicts.
    expect(events.some((e) => e.type === "board_update")).toBe(true);
    const handoffs = events.filter((e) => e.type === "agent_handoff");
    expect(handoffs.length).toBe(3);
    expect(events.filter((e) => e.type === "teammate_done").length).toBe(3);
    const verdicts = events.filter((e) => e.type === "verification_result") as Array<{ passed: boolean }>;
    expect(verdicts.length).toBe(3);
    expect(verdicts.every((v) => v.passed)).toBe(true);

    // Every card landed in done; mission marked done.
    const snap = boardDb.board(result.missionId!)!;
    expect(snap.tasks.every((t) => t.status === "done")).toBe(true);
    expect(snap.mission.status).toBe("done");
    expect(snap.memory.some((m) => m.key === "goal")).toBe(true);
    expect(snap.memory.some((m) => m.key === "constraints")).toBe(true);

    // Artifacts persisted for the note; main chat gets one final deliverable.
    expect(artifacts.map((a) => a.name)).toEqual(["executor", "reviewer"]);
    expect(messages.map((m) => m.agent)).toEqual(["builder"]);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "completed" });
  });

  it("stops early with a clarifying question", async () => {
    const { events, messages, artifacts, run } = harness(new FakeProvider(CLARIFY_PLAN));
    const result = await run();

    expect(result.outcome).toBe("clarify");
    expect(result.final).toBe("Which audience?");
    expect(messages).toHaveLength(1);
    expect(artifacts).toHaveLength(0);
    expect(events.some((e) => e.type === "board_update")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "run:done", outcome: "clarify" });
  });

  it("falls back to a default 3-task board on non-JSON plans", async () => {
    const { boardDb, run } = harness(new FakeProvider(null));
    const result = await run("write a poem about coffee");
    expect(result.outcome).toBe("completed");
    const snap = boardDb.board(result.missionId!)!;
    expect(snap.tasks).toHaveLength(3);
    expect(snap.tasks.every((t) => t.status === "done")).toBe(true);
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
    const chatPlan = JSON.stringify({ intent: "chat", needsClarification: false, title: "", constraints: [], tasks: [] });
    const { artifacts, run } = harness(new FakeProvider(chatPlan), "builder");
    const result = await run("tell me something interesting");
    expect(result.conversational).toBe(true);
    expect(artifacts).toHaveLength(0);
  });

  it("does not flag imperative build prompts as conversational", async () => {
    const { artifacts, run } = harness(new FakeProvider(GOOD_PLAN), "builder");
    const result = await run("create a launch checklist for a coffee subscription");
    expect(result.conversational).toBeUndefined();
    expect(artifacts.length).toBeGreaterThan(0);
    expect(artifacts.at(-1)!.name).toBe("reviewer");
  });
});

describe("runChat — empty teammate output", () => {
  it("routes a silent teammate to needs_you instead of marking it done", async () => {
    class SilentTeammate extends FakeProvider {
      async generateTurn(opts: Parameters<FakeProvider["generateTurn"]>[0]): Promise<string> {
        if (opts.systemPrompt.includes('on mission "')) return "   ";
        return super.generateTurn(opts);
      }
    }
    const { boardDb, run } = harness(new SilentTeammate(GOOD_PLAN));
    const result = await run();
    // Orchestrator surfaces a paused-style chat message; the card is needs_you.
    expect(result.outcome).toBe("completed");
    const snap = boardDb.board(result.missionId!)!;
    const stuck = snap.tasks.find((t) => t.status === "needs_you");
    expect(stuck).toBeTruthy();
    expect(stuck!.verifyResult).toContain("no output");
    expect(snap.tasks.some((t) => t.status === "done")).toBe(false);
  });
});

describe("runChat — Local Mac tool loop", () => {
  /** Provider that emits a tool call on round 1, then answers with the data. */
  class ToolProvider implements LLMProvider {
    id = "local" as const;
    label = "Tool";
    modelName = "tool-model";
    isReady = () => true;
    readyHint = () => undefined;
    callsSeen: TurnOptions[] = [];
    dir = "~/approved";
    async generateTurn(opts: TurnOptions): Promise<string> {
      this.callsSeen.push(opts);
      const last = opts.messages.at(-1)?.content ?? "";
      if (last.includes("Tool results:")) {
        return "You have 2 files in your approved folder: a.txt and b.txt.";
      }
      return `<<tool:list_or_count_files {"directory":${JSON.stringify(this.dir)}}>>`;
    }
  }

  it("executes real tools, feeds results back, and shows Used Local Mac pill", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { LocalMacTools } = await import("../src/connectors/localMac.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-tools-"));
    fs.writeFileSync(path.join(dir, "a.txt"), "aaa");
    fs.writeFileSync(path.join(dir, "b.txt"), "bbb");
    const tools = new LocalMacTools({ allowedPaths: () => [dir], isLocalBrain: () => true });

    const events: CrewEvent[] = [];
    const messages: Array<{ agent: string; content: string }> = [];
    const provider = new ToolProvider();
    provider.dir = dir;
    const result = await runChat({
      sessionId: "s1",
      prompt: "how many files do I have?",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: (e) => events.push(e),
      recordMessage: (agent, content) => messages.push({ agent, content }),
    });

    // Two provider calls: tool call round + answer round.
    expect(provider.callsSeen).toHaveLength(2);
    // Round 2 received the real fs result.
    const fedBack = provider.callsSeen[1].messages.at(-1)!.content;
    expect(fedBack).toContain("tool_result");
    expect(fedBack).toContain("totalFiles: 2");
    // Final recorded answer uses the real data.
    expect(result.final).toContain("2 files");
    expect(messages).toEqual([{ agent: "assistant", content: result.final }]);
    // The Used Local Mac status pill fired.
    const statuses = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(statuses.some((l) => l.includes("Used Local Mac"))).toBe(true);
  });

  it("never exposes tools or runs the loop when tools are absent", async () => {
    const provider = new ToolProvider(); // emits a tool marker anyway
    const events: CrewEvent[] = [];
    const messages: Array<{ agent: string; content: string }> = [];
    await runChat({
      sessionId: "s1",
      prompt: "how many files do I have?",
      mode: "qa",
      history: [],
      provider,
      emit: (e) => events.push(e),
      recordMessage: (agent, content) => messages.push({ agent, content }),
    });
    // One call only — marker text is NOT executed, loop never ran.
    expect(provider.callsSeen).toHaveLength(1);
    // And the system prompt carried the honest "no file access" clause.
    expect(provider.callsSeen[0].systemPrompt).toContain("no tool execution");
  });
});

describe("runChat — Local Mac prefetch router", () => {
  /** Plain provider that never emits tool markers — relies on injected data. */
  class PlainProvider implements LLMProvider {
    id = "local" as const;
    label = "P";
    modelName = "p";
    isReady = () => true;
    readyHint = () => undefined;
    callsSeen: TurnOptions[] = [];
    async generateTurn(opts: TurnOptions): Promise<string> {
      this.callsSeen.push(opts);
      const user = opts.messages.at(-1)?.content ?? "";
      if (user.includes("totalFiles")) return "Yes — I can see your local files: 2 in your approved folder.";
      return "I cannot access your local file system";
    }
  }

  const makeTools = async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { LocalMacTools } = await import("../src/connectors/localMac.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-prefetch-"));
    fs.writeFileSync(path.join(dir, "a.txt"), "x");
    fs.writeFileSync(path.join(dir, "b.txt"), "y");
    return new LocalMacTools({ allowedPaths: () => [dir], isLocalBrain: () => true });
  };

  it("isLocalFileQuery catches file access asks, ignores normal chat/builds", async () => {
    const { isLocalFileQuery } = await import("../src/orchestrator/orchestrator.js");
    for (const q of [
      "can you access my local?",
      "how many files are in my Downloads?",
      "find my resume",
      "list files on Desktop",
      "what's in my Documents folder",
      "can you see my files?",
    ]) {
      expect(isLocalFileQuery(q), q).toBe(true);
    }
    for (const q of ["hi", "write a haiku", "create a landing page", "can you edit a pdf file?", "draft an email"]) {
      expect(isLocalFileQuery(q), q).toBe(false);
    }
  });

  it("injects a real fs snapshot so the model never claims no access", async () => {
    const tools = await makeTools();
    const provider = new PlainProvider();
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "can you access my local?",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    // The model received the real listing in its user turn.
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toContain("Local Mac Connector is ACTIVE");
    expect(userMsg).toContain("totalFiles: 2");
    expect(userMsg).toContain("a.txt");
    // Status pills show the scan happened.
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("Scanning"))).toBe(true);
    expect(labels.some((l) => l.includes("Used"))).toBe(true);
  });

  it("runs search_local_files too for 'find my X' queries", async () => {
    const tools = await makeTools();
    const provider = new PlainProvider();
    await runChat({
      sessionId: "s1",
      prompt: "find my a.txt",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: () => {},
      recordMessage: () => {},
    });
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toContain('Search "a.txt"');
    expect(userMsg).toContain("a.txt");
  });

  it("no prefetch for non-file prompts — model gets the raw question only", async () => {
    const tools = await makeTools();
    const provider = new PlainProvider();
    await runChat({
      sessionId: "s1",
      prompt: "write a haiku",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: () => {},
      recordMessage: () => {},
    });
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toBe("write a haiku");
  });
});

describe("runChat — system stats prefetch", () => {
  class PlainProvider implements LLMProvider {
    id = "local" as const;
    label = "P";
    modelName = "p";
    isReady = () => true;
    readyHint = () => undefined;
    callsSeen: TurnOptions[] = [];
    async generateTurn(opts: TurnOptions): Promise<string> {
      this.callsSeen.push(opts);
      return "Your RAM usage is X";
    }
  }

  it("isSystemQuery catches RAM/app asks, ignores files and chat", async () => {
    const { isSystemQuery, isLocalFileQuery } = await import("../src/orchestrator/orchestrator.js");
    for (const q of ["check my ram", "what apps are using a lot of memory", "check memory using cmd tools", "how much free ram do I have"]) {
      expect(isSystemQuery(q), q).toBe(true);
    }
    for (const q of ["hi", "list files on Desktop", "how many files in Downloads"]) {
      expect(isSystemQuery(q), q).toBe(false);
    }
    // File asks must NOT route to system stats.
    expect(isSystemQuery("find my resume")).toBe(false);
  });

  it("injects real RAM + top-apps JSON into the turn", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { LocalMacTools } = await import("../src/connectors/localMac.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-stats-"));
    const tools = new LocalMacTools({ allowedPaths: () => [dir], isLocalBrain: () => true });
    const provider = new PlainProvider();
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "check my ram and what apps using a lot",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toContain("Local Mac Connector is ACTIVE");
    expect(userMsg).toContain('"usedRamGb"');
    expect(userMsg).toContain('"topApps"');
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("system memory"))).toBe(true);
  });
});

describe("runChat — live token streaming in the tool loop", () => {
  /** Emits canned chunk arrays, one per generateTurn call. */
  class StreamProvider implements LLMProvider {
    callsSeen: TurnOptions[] = [];
    constructor(private rounds: string[][]) {}
    id = "local" as const;
    label = "Fake";
    modelName = "fake";
    isReady = () => true;
    readyHint = () => undefined;
    async generateTurn(o: TurnOptions): Promise<string> {
      this.callsSeen.push(o);
      const chunks = this.rounds.shift() ?? ["(empty)"];
      let out = "";
      for (const c of chunks) {
        out += c;
        o.onToken?.(c);
      }
      return out;
    }
  }

  const stubTools = () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    return {
      calls,
      execute: async (c: { name: string; args: Record<string, unknown> }) => {
        calls.push(c);
        return { ok: true, result: "TOOL DATA" };
      },
      describeForPrompt: () => "\ntools active",
    };
  };

  const runWith = (provider: LLMProvider, tools: ReturnType<typeof stubTools>) => {
    const events: CrewEvent[] = [];
    const run = runChat({
      sessionId: "s1",
      prompt: "what files do I have?",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    return { events, run };
  };

  it("streams tokens incrementally — never one end-of-turn dump", async () => {
    const tools = stubTools();
    const { events, run } = runWith(
      new StreamProvider([["Here ", "are ", "your ", "results ", "now."]]),
      tools,
    );
    await run;
    const toks = events.filter((e) => e.type === "agent:token").map((e) => (e as { text: string }).text);
    expect(toks.length).toBeGreaterThan(1); // many small deltas, not one dump
    expect(toks.join("")).toBe("Here are your results now.");
  });

  it("streams the pre-marker preface live and never leaks <<tool: markup", async () => {
    const tools = stubTools();
    const { events, run } = runWith(
      new StreamProvider([
        // Marker split across chunk boundaries.
        ["Let me check ", "your files.", " <<to", "ol:list_or_count_files {}", ">>"],
        ["Here ", "are ", "real counts."],
      ]),
      tools,
    );
    await run;
    const toks = events.filter((e) => e.type === "agent:token").map((e) => (e as { text: string }).text);
    const joined = toks.join("");
    expect(joined).toContain("Let me check your files.");
    expect(joined).toContain("Here are real counts.");
    expect(joined).not.toContain("<<");
    expect(joined).not.toContain("tool:");
    expect(joined).not.toContain("TOOL DATA");
    expect(tools.calls.map((c) => c.name)).toEqual(["list_or_count_files"]);
  });

  it("cuts the tail at a truncated marker that never closes", async () => {
    const tools = stubTools();
    const { events, run } = runWith(
      new StreamProvider([["All good", " — done. <<tool:broken"]]),
      tools,
    );
    await run;
    const joined = events
      .filter((e) => e.type === "agent:token")
      .map((e) => (e as { text: string }).text)
      .join("");
    expect(joined).toContain("All good");
    expect(joined).not.toContain("<<");
  });
});

describe("runChat — QA fix regressions", () => {
  class PlainProvider implements LLMProvider {
    id = "local" as const;
    label = "P";
    modelName = "p";
    isReady = () => true;
    readyHint = () => undefined;
    callsSeen: TurnOptions[] = [];
    constructor(private reply = "answer") {}
    async generateTurn(opts: TurnOptions): Promise<string> {
      this.callsSeen.push(opts);
      return this.reply;
    }
  }

  it("F3: no Local Mac prefetch when tools lack allowedDirs (cloud brain)", async () => {
    // Cloud brains get {execute, describeForPrompt} with NO allowedDirs —
    // file/system prefetch must not fire phantom scans.
    const calls: string[] = [];
    const cloudTools = {
      execute: async (c: { name: string; args: Record<string, unknown> }) => {
        calls.push(c.name);
        return { ok: true, result: "x" };
      },
      describeForPrompt: () => "",
    };
    const events: CrewEvent[] = [];
    const provider = new PlainProvider();
    await runChat({
      sessionId: "s1",
      prompt: "find my resume on the desktop",
      mode: "qa",
      history: [],
      provider,
      tools: cloudTools,
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    expect(calls).toEqual([]); // prefetch never executed a local tool
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("Scanning"))).toBe(false);
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toBe("find my resume on the desktop"); // raw prompt, no injected block
  });

  it("F11: system-stats query wins over file scan ('check my mac's ram')", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { LocalMacTools } = await import("../src/connectors/localMac.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-order-"));
    const tools = new LocalMacTools({ allowedPaths: () => [dir], isLocalBrain: () => true });
    const provider = new PlainProvider();
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "check my mac's ram usage",
      mode: "qa",
      history: [],
      provider,
      tools,
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    const userMsg = provider.callsSeen.at(-1)!.messages.at(-1)!.content;
    expect(userMsg).toContain("system stats");
    expect(userMsg).not.toContain("Approved folders"); // no folder scan injected
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("system memory"))).toBe(true);
    expect(labels.some((l) => l.includes("Scanning"))).toBe(false);
  });

  it("F12: warns when attachments were provided but never read", async () => {
    const provider = new PlainProvider("Here is your answer.");
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "summarize this",
      mode: "qa",
      history: [],
      provider,
      attachments: [{ id: "a1", filename: "report.pdf", sizeBytes: 100, pageCount: 1 }],
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("never read"))).toBe(true);
    // Warning must precede run:done.
    const warnIdx = events.findIndex((e) => e.type === "run:status" && (e as any).label?.includes("never read"));
    const doneIdx = events.findIndex((e) => e.type === "run:done");
    expect(warnIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeLessThan(doneIdx);
  });

  it("F12: no warning when an attachment tool was used", async () => {
    const provider = new (class implements LLMProvider {
      id = "local" as const;
      label = "P";
      modelName = "p";
      isReady = () => true;
      readyHint = () => undefined;
      calls = 0;
      async generateTurn(o: TurnOptions): Promise<string> {
        this.calls++;
        if (o.messages.at(-1)?.content.includes("Tool results:")) return "Read it: fee is $150.";
        return '<<tool:read_attached_document {"attachmentId":"a1"}>>';
      }
    })();
    const tools = {
      execute: async () => ({ ok: true, result: "file contents" }),
      describeForPrompt: () => "",
    };
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "what does it say",
      mode: "qa",
      history: [],
      provider,
      tools,
      attachments: [{ id: "a1", filename: "report.pdf", sizeBytes: 100 }],
      emit: (e) => events.push(e),
      recordMessage: () => {},
    });
    const labels = events.filter((e) => e.type === "run:status").map((e) => (e as any).label);
    expect(labels.some((l) => l.includes("never read"))).toBe(false);
  });

  it("F9: extractSearchTerm rejects stopwords and garbage fragments", async () => {
    const { extractSearchTerm } = await import("../src/orchestrator/orchestrator.js");
    expect(extractSearchTerm("find my resume")).toBe("resume");
    expect(extractSearchTerm("find my the")).toBeUndefined();
    expect(extractSearchTerm("find my and")).toBeUndefined();
    expect(extractSearchTerm("find my nd")).toBeUndefined(); // 2-char fragment
    expect(extractSearchTerm("find my files")).toBeUndefined();
    expect(extractSearchTerm("locate my q3 report")).toBe("q3"); // short but has digit
    expect(extractSearchTerm("search for my lease.pdf")).toBe("lease.pdf");
  });
});
