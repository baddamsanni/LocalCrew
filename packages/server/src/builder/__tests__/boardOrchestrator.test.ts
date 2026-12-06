import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoardDb } from "../boardDb.js";
import {
  BuilderEngine,
  MAX_DELEGATION_DEPTH,
  MAX_FAN_OUT,
  MAX_LIFETIME_TASKS,
  type BuilderEngineDeps,
} from "../builderEngine.js";
import type { CrewEvent } from "../../orchestrator/orchestrator.js";
import type { LLMProvider, TurnOptions } from "../../providers/types.js";
import type { ToolCall, ToolResult } from "../../connectors/localMac.js";

// ---------------------------------------------------------------------------
// Scripted fake brain — routes by system-prompt markers, same contract the
// real engine relies on (TEAM LEAD plan JSON / teammate work / verdict JSON).
// ---------------------------------------------------------------------------

const PLAN = JSON.stringify({
  intent: "build",
  needsClarification: false,
  title: "Test mission",
  constraints: ["never fabricate data"],
  tasks: [{ title: "Do the work", description: "produce output", assignee: "builder" }],
});

const VERDICT_PASS = '{"verdict":"pass","reason":"output matches constraints"}';
const VERDICT_FAIL = '{"verdict":"fail","reason":"missing required section"}';

class ScriptedProvider implements LLMProvider {
  id = "local" as const;
  label = "Scripted";
  modelName = "scripted";
  /** Every user/assistant message the model saw — for assertions. */
  seen: string[] = [];
  /** Optional per-call override inspected before the default routing. */
  hook?: (opts: TurnOptions, call: number) => string | undefined;
  private call = 0;

  isReady = () => true;
  readyHint = () => undefined;

  async generateTurn(opts: TurnOptions): Promise<string> {
    const n = this.call++;
    const sys = opts.systemPrompt;
    const lastUser = opts.messages.at(-1)?.content ?? "";
    this.seen.push(lastUser);

    const hooked = this.hook?.(opts, n);
    if (hooked !== undefined) return this.stream(opts, hooked);

    let out: string;
    if (sys.includes("TEAM LEAD")) out = PLAN;
    else if (sys.includes("Respond ONLY with the verdict JSON")) out = VERDICT_PASS;
    else if (sys.includes('on mission "')) {
      // Teammate turn — after tool results arrive, close with a summary.
      out = lastUser.includes("Tool results:") ? "SUMMARY: finished the assignment" : "WORK OUTPUT\nSUMMARY: did the task";
    } else {
      out = "generic reply";
    }
    return this.stream(opts, out);
  }

  private stream(opts: TurnOptions, out: string): string {
    if (opts.onToken) for (const ch of out.split(" ")) opts.onToken(ch + " ");
    return out;
  }
}

function makeDeps(overrides: Partial<BuilderEngineDeps> = {}): { deps: BuilderEngineDeps; events: CrewEvent[]; board: BoardDb } {
  const events: CrewEvent[] = [];
  const board = new BoardDb(":memory:");
  const deps: BuilderEngineDeps = {
    provider: new ScriptedProvider(),
    emit: (e) => events.push(e),
    runId: "test-run",
    board,
    ...overrides,
  };
  return { deps, events, board };
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("boardDb — atomic task claiming", () => {
  it("claimTask lets exactly one agent win a backlog card", () => {
    const board = new BoardDb(":memory:");
    const m = board.createMission({ title: "m", teamPreset: "dev-crew" });
    const t = board.createTask({ missionId: m.id, title: "t", assignee: "builder" });

    const first = board.claimTask(t.id, "agent-a");
    expect(first?.status).toBe("in_progress");
    expect(first?.claimedBy).toBe("agent-a");

    // Second claim on the same card must fail — status is no longer backlog.
    expect(board.claimTask(t.id, "agent-b")).toBeUndefined();
    expect(board.getTask(t.id)?.claimedBy).toBe("agent-a");

    // A fresh backlog card is claimable exactly once more.
    const t2 = board.createTask({ missionId: m.id, title: "t2", assignee: "builder" });
    expect(board.claimTask(t2.id, "agent-b")?.claimedBy).toBe("agent-b");
    expect(board.claimTask(t2.id, "agent-a")).toBeUndefined();
    board.close();
  });

  it("transitionTask is guarded by the expected current status", () => {
    const board = new BoardDb(":memory:");
    const m = board.createMission({ title: "m", teamPreset: "dev-crew" });
    const t = board.createTask({ missionId: m.id, title: "t", assignee: "builder" });
    // t is backlog — a review→done transition must be a no-op.
    expect(board.transitionTask(t.id, "review", "done")).toBeUndefined();
    expect(board.getTask(t.id)?.status).toBe("backlog");
    // Once claimed, the matching from-status transition succeeds.
    board.claimTask(t.id, "a");
    expect(board.transitionTask(t.id, "in_progress", "done")?.status).toBe("done");
    board.close();
  });
});

describe("builderEngine — code-enforced limits", () => {
  it("rejects delegation beyond MAX_DELEGATION_DEPTH / MAX_FAN_OUT / MAX_LIFETIME_TASKS", async () => {
    // Scripted teammate: round 1 fires a fan of sibling subtasks, round 2 tries
    // to nest deeper than allowed, round 3 closes out.
    const provider = new ScriptedProvider();
    provider.hook = (opts) => {
      const last = opts.messages.at(-1)?.content ?? "";
      if (!opts.systemPrompt.includes('on mission "')) return undefined;
      if (!last.includes("Tool results:")) {
        // First teammate turn: spawn MAX_FAN_OUT+2 siblings — extras must fail.
        const calls = Array.from({ length: MAX_FAN_OUT + 2 }, (_, i) =>
          `<<tool:create_board_task {"title":"sub-${i}","assignee":"builder"}>>`,
        ).join("\n");
        return calls;
      }
      if (last.includes("Fan-out limit") || last.includes("task limit")) {
        return "SUMMARY: hit the guardrails";
      }
      return undefined;
    };

    const { deps, board } = makeDeps({ provider });
    const engine = new BuilderEngine(deps);
    const result = await engine.run({ prompt: "build something" });

    expect(result.outcome).toBe("completed");
    const snap = board.board(result.missionId!)!;
    // 1 plan task + at most MAX_FAN_OUT root children (siblings share null parent).
    const rootChildren = snap.tasks.filter((t) => t.parentTaskId === null);
    expect(rootChildren.length).toBeLessThanOrEqual(MAX_FAN_OUT + 1); // plan task + fan-out cap on NEW siblings is per-parent…
    // The hard guarantee: lifetime cap held and every rejected call surfaced an error.
    expect(snap.tasks.length).toBeLessThanOrEqual(MAX_LIFETIME_TASKS + 1);
    const toolResults = provider.seen.filter((m) => m.includes("tool_result"));
    expect(toolResults.some((m) => m.includes("Fan-out limit") || m.includes("task limit"))).toBe(true);
  });

  it("enforces MAX_DELEGATION_DEPTH on nested create_board_task", async () => {
    const provider = new ScriptedProvider();
    let phase = 0;
    provider.hook = (opts) => {
      const last = opts.messages.at(-1)?.content ?? "";
      if (!opts.systemPrompt.includes('on mission "')) return undefined;
      const taskId = last.match(/Task id: ([\w-]+)/)?.[1];
      if (!last.includes("Tool results:")) {
        phase = 1;
        return `<<tool:create_board_task {"title":"child","assignee":"builder","parentTaskId":"${taskId}"}>>`;
      }
      if (phase === 1) {
        phase = 2;
        // Dig the created child's id out of the tool_result and try depth 3.
        const childId = last.match(/"id"\s*:\s*"([\w-]+)"/)?.[1];
        if (!childId) return "SUMMARY: no child id";
        return `<<tool:create_board_task {"title":"grandchild","assignee":"builder","parentTaskId":"${childId}"}>>`;
      }
      if (last.includes("depth")) return "SUMMARY: depth limit confirmed";
      return undefined;
    };

    const { deps, board } = makeDeps({ provider });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });
    expect(result.outcome).toBe("completed");
    const snap = board.board(result.missionId!)!;
    const depths = snap.tasks.map((t) => t.depth);
    expect(Math.max(...depths)).toBeLessThanOrEqual(MAX_DELEGATION_DEPTH);
    expect(snap.tasks.some((t) => t.title === "grandchild")).toBe(false);
    expect(provider.seen.some((m) => m.includes(`exceeds the hard limit of ${MAX_DELEGATION_DEPTH}`))).toBe(true);
  });
});

describe("builderEngine — verification gate", () => {
  it("a failed reviewer verdict blocks done and routes the card to needs_you", async () => {
    const provider = new ScriptedProvider();
    provider.hook = (opts) =>
      opts.systemPrompt.includes("Respond ONLY with the verdict JSON") ? VERDICT_FAIL : undefined;

    const { deps, events, board } = makeDeps({ provider });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });

    expect(result.outcome).toBe("needs_you");
    const snap = board.board(result.missionId!)!;
    const task = snap.tasks[0];
    expect(task.status).toBe("needs_you");
    expect(task.verifyResult).toContain("missing required section");
    expect(snap.mission.status).toBe("needs_you");

    const verdictEvents = events.filter((e) => e.type === "verification_result") as Array<{ passed: boolean; reason?: string }>;
    expect(verdictEvents).toHaveLength(1);
    expect(verdictEvents[0].passed).toBe(false);
    expect(verdictEvents[0].reason).toContain("missing required section");

    // Audit log recorded the verdict.
    expect(snap.events.some((e) => e.type === "verification" && e.payloadJson.includes("missing required section"))).toBe(true);
  });

  it("verifyCmd failure also blocks done (local brain only)", async () => {
    // Plan carries a verifyCmd; scripted provider emits it via a custom plan.
    const provider = new ScriptedProvider();
    provider.hook = (opts) => {
      if (opts.systemPrompt.includes("TEAM LEAD")) {
        return JSON.stringify({
          intent: "build",
          needsClarification: false,
          title: "cmd mission",
          constraints: [],
          tasks: [{ title: "run checks", assignee: "builder", verifyCmd: "exit 3" }],
        });
      }
      return undefined;
    };
    const { deps, board } = makeDeps({ provider, allowVerifyCmd: true });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });
    expect(result.outcome).toBe("needs_you");
    const task = board.board(result.missionId!)!.tasks[0];
    expect(task.status).toBe("needs_you");
    expect(task.verifyResult).toContain("exited 3");
  });

  it("sanitizes Python-style null verifyCmd values — never shells out 'None'", async () => {
    const provider = new ScriptedProvider();
    provider.hook = (opts) => {
      if (opts.systemPrompt.includes("TEAM LEAD")) {
        return JSON.stringify({
          intent: "build",
          needsClarification: false,
          title: "null-cmd mission",
          constraints: [],
          tasks: [
            { title: "real check", assignee: "builder", verifyCmd: "exit 0" },
            { title: "fake null", assignee: "builder", verifyCmd: "None" },
            { title: "fake nil", assignee: "builder", verifyCmd: "n/a" },
          ],
        });
      }
      return undefined;
    };
    const { deps, board } = makeDeps({ provider, allowVerifyCmd: true });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });
    expect(result.outcome).toBe("completed");
    const tasks = board.board(result.missionId!)!.tasks;
    expect(tasks.find((t) => t.title === "real check")?.verifyCmd).toBe("exit 0");
    expect(tasks.find((t) => t.title === "fake null")?.verifyCmd).toBeNull();
    expect(tasks.find((t) => t.title === "fake nil")?.verifyCmd).toBeNull();
  });

  it("verifyCmd is skipped on cloud brain — reviewer verdict still gates", async () => {
    const provider = new ScriptedProvider();
    provider.hook = (opts) => {
      if (opts.systemPrompt.includes("TEAM LEAD")) {
        return JSON.stringify({
          intent: "build",
          needsClarification: false,
          title: "cmd mission",
          constraints: [],
          tasks: [{ title: "run checks", assignee: "builder", verifyCmd: "exit 3" }],
        });
      }
      return undefined;
    };
    const { deps, board } = makeDeps({ provider, allowVerifyCmd: false });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });
    // Shell verify skipped → reviewer pass → done despite the failing cmd.
    expect(result.outcome).toBe("completed");
    const task = board.board(result.missionId!)!.tasks[0];
    expect(task.status).toBe("done");
    expect(board.listEvents(result.missionId!).some((e) => e.type === "verify_cmd_skipped")).toBe(true);
  });
});

describe("builderEngine — durability & resume", () => {
  it("board state persists across BoardDb restarts and resume() continues cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-board-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "board.db");

    // Seed a paused mission with one backlog card on "server instance 1".
    const db1 = new BoardDb(dbPath);
    const m = db1.createMission({ title: "persisted", teamPreset: "dev-crew" });
    db1.writeMemory(m.id, "goal", "finish the report", "lead");
    const t = db1.createTask({ missionId: m.id, title: "write it", assignee: "builder" });
    db1.updateMission(m.id, { status: "paused" });
    db1.close();

    // "Server restart" — brand-new BoardDb on the same file.
    const db2 = new BoardDb(dbPath);
    const before = db2.board(m.id)!;
    expect(before.tasks).toHaveLength(1);
    expect(before.tasks[0].status).toBe("backlog");
    expect(before.memory[0].value).toBe("finish the report");

    const events: CrewEvent[] = [];
    const engine = new BuilderEngine({
      provider: new ScriptedProvider(),
      emit: (e) => events.push(e),
      runId: "resume-run",
      board: db2,
    });
    const result = await engine.resume(m.id);
    expect(result.outcome).toBe("completed");

    const after = db2.board(m.id)!;
    expect(after.mission.status).toBe("done");
    expect(after.tasks[0].id).toBe(t.id);
    expect(after.tasks[0].status).toBe("done");
    expect(after.tasks[0].outputSummary).toContain("did the task");
    db2.close();
  });

  it("stale in_progress cards reset to backlog on resume (crash recovery)", async () => {
    const board = new BoardDb(":memory:");
    const m = board.createMission({ title: "crash", teamPreset: "dev-crew" });
    const t = board.createTask({ missionId: m.id, title: "half-done", assignee: "builder" });
    board.claimTask(t.id, "dev-builder"); // simulate crash mid-task
    board.updateTask(t.id, { status: "in_progress" });

    const events: CrewEvent[] = [];
    const engine = new BuilderEngine({
      provider: new ScriptedProvider(),
      emit: (e) => events.push(e),
      runId: "r",
      board,
    });
    const result = await engine.resume(m.id);
    expect(result.outcome).toBe("completed");
    expect(board.getTask(t.id)?.status).toBe("done");
    board.close();
  });
});

describe("builderEngine — privacy lock & budget", () => {
  it("cloud brain lockout applies identically to every teammate role", async () => {
    // Registry-equivalent gate: local tools reject when localBrain is false.
    const calls: ToolCall[] = [];
    const lockedTools = {
      execute: async (call: ToolCall): Promise<ToolResult> => {
        calls.push(call);
        return { ok: false, error: "Local Mac tools require a local GGUF brain — switch Crew Brain to local." };
      },
      describeForPrompt: () => "\nLocal tools (locked on cloud brain): read_local_file, edit_word_doc",
    };

    const provider = new ScriptedProvider();
    provider.hook = (opts) => {
      const last = opts.messages.at(-1)?.content ?? "";
      if (!opts.systemPrompt.includes('on mission "')) return undefined;
      if (!last.includes("Tool results:")) {
        return '<<tool:read_local_file {"path":"/etc/passwd"}>>';
      }
      return undefined; // close with SUMMARY after the rejection
    };

    const { deps, board } = makeDeps({ provider, tools: lockedTools, allowVerifyCmd: false });
    const result = await new BuilderEngine(deps).run({ prompt: "build something" });
    expect(result.outcome).toBe("completed");

    // Every teammate turn that tried a local tool got the lockout error —
    // the engine never bypasses the per-turn tool gate for any role.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.name === "read_local_file")).toBe(true);
    expect(provider.seen.some((m) => m.includes("require a local GGUF brain"))).toBe(true);
    // And the mission still completed honestly (no fabricated file contents).
    const task = board.board(result.missionId!)!.tasks[0];
    expect(task.status).toBe("done");
    expect(task.outputSummary).not.toContain("root:");
  });

  it("auto-pauses the mission when the token budget is exhausted", async () => {
    const provider = new ScriptedProvider();
    // Budget smaller than a single decomposition's estimated tokens.
    const { deps, board } = makeDeps({ provider });
    const engine = new BuilderEngine(deps);
    const result = await engine.run({ prompt: "build something", tokenBudget: 10 });
    expect(result.outcome).toBe("paused");
    const snap = board.board(result.missionId!)!;
    expect(snap.mission.status).toBe("paused");
    // Budget guard froze the board — nothing kept burning tokens.
    expect(snap.tasks.every((t) => t.status !== "in_progress" && t.status !== "review")).toBe(true);
  });
});
