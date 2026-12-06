import { execFile } from "node:child_process";
import type { GbnfJsonSchema } from "node-llama-cpp";
import { parseToolCalls, stripToolMarkers, type ToolCall, type ToolResult } from "../connectors/localMac.js";
import type { ChatMessage } from "../engine.js";
import type { LLMProvider } from "../providers/types.js";
import type { CrewEvent } from "../orchestrator/orchestrator.js";
import {
  getBoardDb,
  type BoardDb,
  type BoardSnapshot,
  type BoardTask,
  type Mission,
  type TaskAssignee,
} from "./boardDb.js";
import { agentForRole, getPreset, resolveAgent, type ResolvedAgent, type TeamPreset } from "./presets.js";

/** Code-enforced orchestration limits — never delegated to the prompt. */
export const MAX_DELEGATION_DEPTH = 2;
export const MAX_FAN_OUT = 6;
export const MAX_LIFETIME_TASKS = 12;
export const BUDGET_WARN_RATIO = 0.8;
const MAX_AGENT_ROUNDS = 3;
const VERIFY_TIMEOUT_MS = 30_000;

// ---- Wire payloads ------------------------------------------------------------

export interface BoardUpdateEvent {
  type: "board_update";
  runId: string;
  missionId: string;
  board: BoardSnapshot;
}

export interface BuilderEngineDeps {
  provider: LLMProvider;
  emit: (evt: CrewEvent) => void;
  /** Connector tool surface (Local Mac / Web / MCP) — same gating as chat turns. */
  tools?: {
    execute(call: ToolCall): Promise<ToolResult>;
    describeForPrompt(): string;
    allowedDirs?(): string[];
  };
  signal?: AbortSignal;
  runId: string;
  board?: BoardDb;
  /** verifyCmd shell execution is only allowed on a local brain (privacy lock). */
  allowVerifyCmd?: boolean;
}

export interface BuilderRunOptions {
  prompt: string;
  presetId?: string;
  tokenBudget?: number;
  /** Resume an existing mission instead of decomposing a new one. */
  missionId?: string;
  history?: ChatMessage[];
}

export interface BuilderRunResult {
  outcome: "completed" | "needs_you" | "paused" | "clarify" | "error";
  missionId?: string;
  title: string;
  deliverable?: string;
  question?: string;
  error?: string;
  /** Human-readable board status line for the chat feed. */
  summary?: string;
}

// ---- Prompt plumbing ------------------------------------------------------------

const MARKS = ["<<tool:", "::tool:", "<|tool_call", "<tool_call|", "<|channel", "<channel|", "<|think", "<think|"];
const MARK_LEN = Math.max(...MARKS.map((m) => m.length));
const firstMark = (s: string, from: number) => {
  let idx = -1;
  for (const m of MARKS) {
    const i = s.indexOf(m, from);
    if (i !== -1 && (idx === -1 || i < idx)) idx = i;
  }
  return idx;
};

/** Rough token estimate — chars/4, consistent across providers. */
const estTokens = (s: string) => Math.ceil(s.length / 4);

const BOARD_PLAN_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["build", "chat"] },
    needsClarification: { type: "boolean" },
    question: { type: "string" },
    title: { type: "string" },
    constraints: { type: "array", items: { type: "string" } },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          assignee: { type: "string", enum: ["lead", "researcher", "builder", "reviewer"] },
          verifyCmd: { type: "string" },
        },
        required: ["title", "assignee"],
      },
    },
  },
  required: ["needsClarification", "title", "tasks"],
} as unknown as GbnfJsonSchema;

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "fail"] },
    reason: { type: "string" },
  },
  required: ["verdict", "reason"],
} as unknown as GbnfJsonSchema;

interface LeadPlan {
  intent?: "chat" | "build";
  needsClarification: boolean;
  question?: string;
  title: string;
  constraints: string[];
  tasks: Array<{ title: string; description?: string; assignee: TaskAssignee; verifyCmd?: string }>;
}

function parseLeadPlan(text: string): LeadPlan | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Partial<LeadPlan>;
    const tasks = Array.isArray(raw.tasks)
      ? raw.tasks
          .filter((t): t is LeadPlan["tasks"][number] => typeof t === "object" && t !== null && typeof (t as { title?: unknown }).title === "string")
          .map((t) => ({
            ...t,
            assignee: (["lead", "researcher", "builder", "reviewer"] as const).includes(t.assignee as TaskAssignee)
              ? (t.assignee as TaskAssignee)
              : ("builder" as const),
          }))
      : [];
    return {
      intent: raw.intent === "chat" || raw.intent === "build" ? raw.intent : undefined,
      needsClarification: Boolean(raw.needsClarification),
      question: typeof raw.question === "string" ? raw.question : undefined,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Untitled mission",
      constraints: Array.isArray(raw.constraints) ? raw.constraints.map(String).filter(Boolean).slice(0, 10) : [],
      tasks,
    };
  } catch {
    return null;
  }
}

function fallbackPlan(prompt: string): LeadPlan {
  return {
    needsClarification: false,
    title: prompt.split(/\s+/).slice(0, 8).join(" ").slice(0, 60) || "Untitled mission",
    constraints: [],
    tasks: [
      { title: "Research & gather context", description: prompt, assignee: "researcher" },
      { title: "Produce the deliverable", description: prompt, assignee: "builder" },
      { title: "Verify against the goal", description: "Check the deliverable satisfies the request", assignee: "reviewer" },
    ],
  };
}

/** Small models emit Python-style nulls ("None"/"null"/"n/a") for absent verifyCmd — never shell-exec those. */
function cleanVerifyCmd(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || /^(none|null|n\/a|nil|undefined)$/i.test(s)) return null;
  return s.slice(0, 500);
}

const BOARD_TOOL_DOCS = `
## Team-board tools (always available)
Emit markers exactly like connector tools: <<tool:TOOL_NAME {"arg":"value"}>>
- create_board_task {title, description?, assignee: "lead"|"researcher"|"builder"|"reviewer", parentTaskId?, verifyCmd?} — delegate a subtask. Limits are enforced in code: depth ≤ ${MAX_DELEGATION_DEPTH}, ≤ ${MAX_FAN_OUT} children per parent, ≤ ${MAX_LIFETIME_TASKS} tasks per mission.
- write_team_memory {key, value} — store a shared fact/constraint/decision for the whole squad.
- get_mission_board {} — read the current board (tasks + memory) as JSON.
When your assignment is complete, end your reply with a line starting "SUMMARY:" followed by a 1–3 sentence summary of what you did and how to verify it.`;

// ---- Engine ---------------------------------------------------------------------

export class BuilderEngine {
  private board: BoardDb;
  private deps: BuilderEngineDeps;
  private tokensThisRun = 0;

  constructor(deps: BuilderEngineDeps) {
    this.deps = deps;
    this.board = deps.board ?? getBoardDb();
  }

  private emit(evt: CrewEvent): void {
    this.deps.emit(evt);
  }

  private snapshot(missionId: string): BoardSnapshot {
    const b = this.board.board(missionId);
    if (!b) throw new Error(`mission ${missionId} vanished`);
    return { ...b, events: b.events.slice(0, 100) };
  }

  private boardUpdate(missionId: string): void {
    this.emit({ type: "board_update", runId: this.deps.runId, missionId, board: this.snapshot(missionId) } as CrewEvent);
  }

  private audit(missionId: string, taskId: string | null, agent: string | null, type: string, payload?: unknown): void {
    this.board.addEvent({ missionId, taskId, agent, type, payload });
  }

  private addTokens(n: number, mission: Mission): void {
    this.tokensThisRun += n;
    this.board.updateMission(mission.id, { tokensUsed: mission.tokensUsed + n });
    const m = this.board.getMission(mission.id)!;
    if (m.tokenBudget > 0) {
      const ratio = m.tokensUsed / m.tokenBudget;
      if (ratio >= 1 && m.status === "active") {
        // Auto-pause: move active cards to needs_you and freeze the mission.
        for (const t of this.board.listTasks(mission.id)) {
          if (t.status === "in_progress" || t.status === "review") {
            this.board.transitionTask(t.id, t.status, "needs_you", {
              verifyResult: "Mission token budget exhausted — auto-paused.",
            });
          }
        }
        this.board.updateMission(mission.id, { status: "paused" });
        this.emit({
          type: "run:status",
          runId: this.deps.runId,
          label: `Token budget exhausted (${m.tokensUsed}/${m.tokenBudget}) — mission auto-paused. Resume or raise the budget.`,
        });
        this.boardUpdate(mission.id);
      } else if (ratio >= BUDGET_WARN_RATIO && ratio < 1) {
        this.emit({
          type: "run:status",
          runId: this.deps.runId,
          label: `Token budget ${Math.round(ratio * 100)}% used (${m.tokensUsed}/${m.tokenBudget}) — mission will auto-pause at 100%.`,
        });
      }
    }
  }

  private budgetExceeded(mission: Mission): boolean {
    const m = this.board.getMission(mission.id)!;
    return m.tokenBudget > 0 && m.tokensUsed >= m.tokenBudget;
  }

  // ---- Team Lead decomposition ----------------------------------------------------

  private async decompose(prompt: string, preset: TeamPreset, history: ChatMessage[] | undefined): Promise<{ plan: LeadPlan; mission: Mission; tokens: number }> {
    const lead = preset.agents.find((a) => a.role === "lead") ?? preset.agents[0];
    const systemPrompt =
      `${lead.prompt}\n\nYou are the TEAM LEAD. Respond ONLY with the JSON plan — no prose.\n` +
      `JSON shape: {"intent":"build"|"chat","needsClarification":bool,"question":"…","title":"…",` +
      `"constraints":["hard rules the team must honor"],"tasks":[{title,description,assignee,verifyCmd?}]}.\n` +
      `Rules: 1–${MAX_FAN_OUT} top-level tasks, each assigned to exactly one role ` +
      `(${preset.agents.map((a) => a.role).join("/")}). verifyCmd only for shell-checkable code tasks. ` +
      `If the request is conversational, set intent "chat".`;

    const msgs: ChatMessage[] = [...(history ?? []).slice(-4), { role: "user", content: prompt }];
    let tokens = estTokens(systemPrompt) + estTokens(JSON.stringify(msgs));
    let raw = "";
    const streamed = await this.deps.provider.generateTurn({
      systemPrompt,
      messages: msgs,
      jsonSchema: BOARD_PLAN_SCHEMA,
      maxTokens: 1024,
      signal: this.deps.signal,
      onToken: (t) => {
        raw += t;
      },
    });
    const planText = raw || streamed;
    tokens += estTokens(planText);

    const plan = parseLeadPlan(planText) ?? fallbackPlan(prompt);
    const mission = this.board.createMission({
      title: plan.title,
      teamPreset: preset.id,
      tokenBudget: 0, // set by caller via mission update below
    });
    return { plan, mission, tokens };
  }

  // ---- Board tools (internal — never leave the process) ----------------------------

  private boardToolNames = new Set(["create_board_task", "write_team_memory", "get_mission_board"]);

  private async runBoardTool(call: ToolCall, mission: Mission, authorAgent: string): Promise<ToolResult> {
    const args = call.args ?? {};
    switch (call.name) {
      case "create_board_task": {
        const title = String(args.title ?? "").trim();
        if (!title) return { ok: false, error: "create_board_task requires a non-empty title" };
        const all = this.board.listTasks(mission.id);
        if (all.length >= MAX_LIFETIME_TASKS) {
          return { ok: false, error: `Mission task limit reached (${MAX_LIFETIME_TASKS}) — board is full, finish existing tasks first.` };
        }
        const parentId = args.parentTaskId ? String(args.parentTaskId) : null;
        const parent = parentId ? this.board.getTask(parentId) : undefined;
        if (parentId && (!parent || parent.missionId !== mission.id)) {
          return { ok: false, error: `parentTaskId "${parentId}" is not a task in this mission` };
        }
        const depth = parent ? parent.depth + 1 : 1;
        if (depth > MAX_DELEGATION_DEPTH) {
          return { ok: false, error: `Delegation depth ${depth} exceeds the hard limit of ${MAX_DELEGATION_DEPTH}.` };
        }
        const siblings = all.filter((t) => (t.parentTaskId ?? null) === (parentId ?? null)).length;
        if (siblings >= MAX_FAN_OUT) {
          return { ok: false, error: `Fan-out limit reached — parent already has ${MAX_FAN_OUT} children.` };
        }
        const assignee = (["lead", "researcher", "builder", "reviewer"] as const).includes(args.assignee as TaskAssignee)
          ? (args.assignee as TaskAssignee)
          : "builder";
        const task = this.board.createTask({
          missionId: mission.id,
          parentTaskId: parentId,
          title: title.slice(0, 140),
          description: String(args.description ?? ""),
          assignee,
          depth,
          verifyCmd: cleanVerifyCmd(args.verifyCmd),
          sortOrder: all.length,
        });
        this.audit(mission.id, task.id, authorAgent, "task_created", { title: task.title, assignee, depth, parentTaskId: parentId });
        this.boardUpdate(mission.id);
        return { ok: true, result: JSON.stringify({ id: task.id, title: task.title, assignee: task.assignee, status: task.status, depth }) };
      }
      case "write_team_memory": {
        const key = String(args.key ?? "").trim();
        const value = String(args.value ?? "").trim();
        if (!key || !value) return { ok: false, error: "write_team_memory requires key and value" };
        const mem = this.board.writeMemory(mission.id, key.slice(0, 80), value.slice(0, 4000), authorAgent);
        this.audit(mission.id, null, authorAgent, "memory_write", { key: mem.key });
        this.emit({
          type: "memory_write",
          runId: this.deps.runId,
          missionId: mission.id,
          key: mem.key,
          authorAgent,
        } as CrewEvent);
        return { ok: true, result: `Saved memory "${mem.key}".` };
      }
      case "get_mission_board": {
        const snap = this.snapshot(mission.id);
        return {
          ok: true,
          result: JSON.stringify({
            mission: { title: snap.mission.title, status: snap.mission.status },
            tasks: snap.tasks.map((t) => ({ id: t.id, title: t.title, assignee: t.assignee, status: t.status, depth: t.depth })),
            memory: snap.memory.map((m) => ({ key: m.key, value: m.value.slice(0, 500), author: m.authorAgent })),
          }),
        };
      }
      default:
        return { ok: false, error: `Unknown board tool "${call.name}"` };
    }
  }

  // ---- Teammate turn -----------------------------------------------------------------

  private memoryContext(missionId: string): string {
    const mem = this.board.memoryMap(missionId);
    if (!mem.size) return "";
    const lines = [...mem.values()].map((m) => `- ${m.key} (by ${m.authorAgent}): ${m.value.slice(0, 800)}`);
    return `\n\n## Team memory (shared facts — treat as ground truth)\n${lines.join("\n")}`;
  }

  private async teammateTurn(
    agent: ResolvedAgent,
    mission: Mission,
    task: BoardTask,
  ): Promise<{ output: string; mutated: boolean; tokens: number }> {
    const { provider, signal } = this.deps;
    const systemPrompt =
      `${agent.systemPrompt}\n\nYou are "${agent.label}" on mission "${mission.title}". ` +
      `Your current task: "${task.title}"${task.description ? ` — ${task.description}` : ""}. ` +
      `Work only on this task. Depth/assignee limits are enforced in code.${this.memoryContext(mission.id)}${BOARD_TOOL_DOCS}`;

    const toolDoc = this.deps.tools?.describeForPrompt() ?? "";
    const fullSystem = toolDoc ? `${systemPrompt}\n\n## Connector tools\n${toolDoc}` : systemPrompt;

    const msgs: ChatMessage[] = [
      {
        role: "user",
        content:
          `Mission goal: ${this.board.memoryMap(mission.id).get("goal")?.value ?? mission.title}\n\n` +
          `Assignment (${agent.label}): ${task.title}\nTask id: ${task.id}\n${task.description}\n\n` +
          `Do the work now. Use tools if needed, then finish with "SUMMARY:" + 1–3 sentences.`,
      },
    ];

    let tokens = estTokens(fullSystem) + estTokens(JSON.stringify(msgs));
    let mutated = false;
    let lastText = "";
    const MUTATING = new Set(["edit_word_doc", "edit_attached_document"]);

    for (let round = 0; round < MAX_AGENT_ROUNDS; round++) {
      if (signal?.aborted) break;
      let raw = "";
      let flushed = 0;
      const text = await provider.generateTurn({
        systemPrompt: fullSystem,
        messages: msgs,
        maxTokens: 2048,
        signal,
        onThink: (t) => this.emit({ type: "thinking", runId: this.deps.runId, agent: "builder", delta: t }),
        onToken: (t) => {
          raw += t;
          const idx = firstMark(raw, flushed);
          const safeEnd = idx === -1 ? Math.max(flushed, raw.length - MARK_LEN) : idx;
          if (safeEnd > flushed) {
            this.emit({
              type: "teammate_chunk",
              runId: this.deps.runId,
              missionId: mission.id,
              agent: agent.id,
              taskId: task.id,
              text: raw.slice(flushed, safeEnd),
            } as CrewEvent);
            flushed = safeEnd;
          }
        },
      });
      lastText = raw || text;
      tokens += estTokens(lastText);
      if (signal?.aborted) break;

      const calls = parseToolCalls(lastText);
      if (calls.length === 0) {
        const tail = stripToolMarkers(raw.slice(flushed));
        if (tail.trim()) {
          this.emit({
            type: "teammate_chunk",
            runId: this.deps.runId,
            missionId: mission.id,
            agent: agent.id,
            taskId: task.id,
            text: tail,
          } as CrewEvent);
        }
        break;
      }

      msgs.push({ role: "assistant", content: lastText });
      const results: string[] = [];
      for (const call of calls) {
        this.emit({
          type: "run:status",
          runId: this.deps.runId,
          label: `${agent.label}: ${call.name}`,
          tool: call.name,
        });
        this.audit(mission.id, task.id, agent.id, "tool_call", { tool: call.name, args: call.args });
        let r: ToolResult;
        if (this.boardToolNames.has(call.name)) {
          r = await this.runBoardTool(call, mission, agent.id);
        } else if (this.deps.tools) {
          r = await this.deps.tools.execute(call);
          if (r.ok && (MUTATING.has(call.name) || r.fileReady || r.preview)) mutated = true;
        } else {
          r = { ok: false, error: `Tool "${call.name}" is not available — no connector tools are enabled for this turn.` };
        }
        this.audit(mission.id, task.id, agent.id, "tool_result", { tool: call.name, ok: r.ok, error: r.error });
        if (r.preview) this.emit({ type: "preview", runId: this.deps.runId, preview: r.preview });
        if (r.fileReady) this.emit({ type: "file_ready", runId: this.deps.runId, file: r.fileReady });
        results.push(`<tool_result name="${call.name}">${r.ok ? r.result : `ERROR: ${r.error}`}</tool_result>`);
      }
      msgs.push({ role: "user", content: `Tool results:\n${results.join("\n")}\n\nContinue your task or finish with SUMMARY:.` });
    }

    const output = stripToolMarkers(lastText).trim();
    this.emit({
      type: "teammate_done",
      runId: this.deps.runId,
      missionId: mission.id,
      agent: agent.id,
      taskId: task.id,
      output: output.slice(0, 4000),
    } as CrewEvent);
    return { output, mutated, tokens };
  }

  // ---- Verification gate ---------------------------------------------------------------

  private async verifyTask(
    preset: TeamPreset,
    mission: Mission,
    task: BoardTask,
  ): Promise<{ passed: boolean; reason: string; tokens: number }> {
    let tokens = 0;
    const failures: string[] = [];

    // 1) verifyCmd — shell-checkable tasks, local brain only.
    if (task.verifyCmd) {
      if (this.deps.allowVerifyCmd) {
        const r = await new Promise<{ code: number; stderr: string }>((resolve) => {
          execFile("/bin/sh", ["-c", task.verifyCmd!], { timeout: VERIFY_TIMEOUT_MS }, (err, _stdout, stderr) => {
            resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr ?? "") });
          });
        });
        tokens += estTokens(task.verifyCmd) + estTokens(r.stderr);
        this.audit(mission.id, task.id, "system", "verify_cmd", { cmd: task.verifyCmd, code: r.code });
        if (r.code !== 0) failures.push(`verifyCmd exited ${r.code}: ${r.stderr.slice(-300)}`);
      } else {
        this.audit(mission.id, task.id, "system", "verify_cmd_skipped", { reason: "cloud brain — shell verify disabled" });
      }
    }

    // 2) Fresh read-only Reviewer check against constraints + output.
    const reviewer = agentForRole(preset.id, "reviewer");
    if (reviewer) {
      const resolved = resolveAgent(reviewer.id)!;
      const memory = this.board.memoryMap(mission.id);
      const constraints = memory.get("constraints")?.value ?? "(none recorded)";
      const systemPrompt =
        `${resolved.systemPrompt}\n\nRespond ONLY with the verdict JSON — no prose. ` +
        `Task under review: "${task.title}". Output to check:\n${(task.outputSummary ?? "").slice(0, 6000)}`;
      const msgs: ChatMessage[] = [
        {
          role: "user",
          content:
            `Mission: ${mission.title}\nGoal: ${memory.get("goal")?.value ?? mission.title}\n` +
            `Constraints:\n${constraints}\n\nTask "${task.title}" (${task.assignee}) produced the output above. ` +
            `Did it satisfy the task and honor every constraint? Verdict JSON only.`,
        },
      ];
      tokens += estTokens(systemPrompt) + estTokens(JSON.stringify(msgs));
      let verdictText = "";
      verdictText = await this.deps.provider.generateTurn({
        systemPrompt,
        messages: msgs,
        jsonSchema: VERDICT_SCHEMA,
        maxTokens: 300,
        signal: this.deps.signal,
      });
      tokens += estTokens(verdictText);
      try {
        const v = JSON.parse(verdictText.slice(verdictText.indexOf("{"), verdictText.lastIndexOf("}") + 1)) as {
          verdict?: string;
          reason?: string;
        };
        if (v.verdict !== "pass") failures.push(`Reviewer: ${v.reason ?? "verdict was not pass"}`);
      } catch {
        failures.push("Reviewer returned an unparseable verdict — treating as fail (safe default).");
      }
    }

    const passed = failures.length === 0;
    const reason = passed ? "All checks passed." : failures.join(" | ");
    this.emit({
      type: "verification_result",
      runId: this.deps.runId,
      missionId: mission.id,
      taskId: task.id,
      passed,
      reason,
    } as CrewEvent);
    this.audit(mission.id, task.id, "reviewer", "verification", { passed, reason });
    this.addTokens(tokens, mission);
    return { passed, reason, tokens };
  }

  // ---- Board processing loop --------------------------------------------------------------

  private agentForTask(preset: TeamPreset, task: BoardTask): ResolvedAgent {
    const byRole = agentForRole(preset.id, task.assignee);
    const agent = byRole ?? preset.agents.find((a) => a.role === "builder") ?? preset.agents[0];
    return resolveAgent(agent.id) ?? { ...agent, presetId: preset.id, systemPrompt: agent.prompt };
  }

  /** Reset stale in-flight cards so a resumed mission starts clean. */
  private resetInflight(missionId: string): void {
    for (const t of this.board.listTasks(missionId)) {
      if (t.status === "in_progress" || t.status === "review") {
        this.board.updateTask(t.id, { status: "backlog", claimedBy: null });
      }
    }
  }

  async processMission(mission: Mission): Promise<BuilderRunResult> {
    const preset = getPreset(mission.teamPreset) ?? getPreset("dev-crew")!;
    this.resetInflight(mission.id);

    // Budget gate runs BEFORE the paused→active reset — an auto-paused mission
    // must stay frozen until the user resumes with a raised budget.
    const current = this.board.getMission(mission.id)!;
    if (this.budgetExceeded(current)) {
      if (current.status === "active") this.board.updateMission(mission.id, { status: "paused" });
      this.boardUpdate(mission.id);
      return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "Token budget exhausted — mission auto-paused." };
    }
    if (current.status === "paused" || current.status === "needs_you") {
      this.board.updateMission(mission.id, { status: "active" });
    }

    for (;;) {
      if (this.deps.signal?.aborted) {
        this.emit({ type: "run:status", runId: this.deps.runId, label: "Stopped — board state saved; resume the mission anytime." });
        return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "Mission paused — board saved to disk." };
      }

      const fresh = this.board.getMission(mission.id)!;
      if (this.budgetExceeded(fresh)) {
        return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "Token budget exhausted — mission auto-paused." };
      }

      const tasks = this.board.listTasks(mission.id);
      const next = tasks.find((t) => t.status === "backlog");
      if (!next) {
        const needsYou = tasks.filter((t) => t.status === "needs_you");
        if (needsYou.length) {
          this.board.updateMission(mission.id, { status: "needs_you" });
          this.boardUpdate(mission.id);
          return {
            outcome: "needs_you",
            missionId: mission.id,
            title: mission.title,
            summary: `${needsYou.length} card${needsYou.length === 1 ? "" : "s"} need${needsYou.length === 1 ? "s" : ""} your input — open the Board tab to approve, retry, or override.`,
          };
        }
        const allDone = tasks.length > 0 && tasks.every((t) => t.status === "done");
        if (allDone) {
          this.board.updateMission(mission.id, { status: "done" });
          this.boardUpdate(mission.id);
          const deliverable = tasks
            .filter((t) => t.status === "done" && t.outputSummary)
            .map((t) => `### ${t.title}\n${t.outputSummary}`)
            .join("\n\n");
          return { outcome: "completed", missionId: mission.id, title: mission.title, deliverable, summary: "Mission complete — all cards verified done." };
        }
        // Nothing claimable and nothing blocking (e.g. empty board edge case).
        this.board.updateMission(mission.id, { status: "paused" });
        return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "No claimable tasks remain — mission paused." };
      }

      // Atomic claim — single conditional UPDATE; changes===1 means we won.
      const agent = this.agentForTask(preset, next);
      const claimed = this.board.claimTask(next.id, agent.id);
      if (!claimed) continue; // lost the race — re-scan

      this.emit({
        type: "agent_handoff",
        runId: this.deps.runId,
        missionId: mission.id,
        agent: agent.id,
        taskId: claimed.id,
        title: claimed.title,
      } as CrewEvent);
      this.audit(mission.id, claimed.id, agent.id, "claimed", { title: claimed.title });
      this.emit({ type: "run:status", runId: this.deps.runId, label: `${agent.label} → ${claimed.title}` });
      this.boardUpdate(mission.id);

      const turn = await this.teammateTurn(agent, this.board.getMission(mission.id)!, claimed);
      this.addTokens(turn.tokens, this.board.getMission(mission.id)!);

      if (this.deps.signal?.aborted) {
        // Leave the card in_progress — resume() resets it to backlog.
        return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "Stopped mid-task — board saved; resume to continue." };
      }

      // Empty output is a failure, not a deliverable — never let it reach done.
      if (!turn.output.trim()) {
        this.board.transitionTask(claimed.id, "in_progress", "needs_you", {
          verifyResult: `${agent.label} produced no output for this task.`,
        });
        this.audit(mission.id, claimed.id, agent.id, "empty_output", {});
        this.board.updateMission(mission.id, { status: "needs_you" });
        this.boardUpdate(mission.id);
        return {
          outcome: "needs_you",
          missionId: mission.id,
          title: mission.title,
          summary: `"${claimed.title}" produced no output — retry or reassign it on the Board.`,
        };
      }

      const summary = (turn.output.match(/SUMMARY:\s*([\s\S]*)$/i)?.[1] ?? turn.output).trim().slice(0, 2000);
      this.board.updateTask(claimed.id, { status: "review", outputSummary: summary || turn.output.slice(0, 2000) || "(no output)" });
      this.audit(mission.id, claimed.id, agent.id, "submitted_review", { mutated: turn.mutated });
      this.emit({ type: "run:status", runId: this.deps.runId, label: `${agent.label} submitted → Reviewer verifying` });
      this.boardUpdate(mission.id);

      const verdict = await this.verifyTask(preset, this.board.getMission(mission.id)!, this.board.getTask(claimed.id)!);
      if (this.deps.signal?.aborted) {
        return { outcome: "paused", missionId: mission.id, title: mission.title, summary: "Stopped during verification — board saved." };
      }

      const current = this.board.getTask(claimed.id)!;
      if (verdict.passed) {
        const done = this.board.transitionTask(claimed.id, "review", "done", { verifyResult: verdict.reason });
        if (done) {
          this.audit(mission.id, claimed.id, "reviewer", "verified_done", { reason: verdict.reason });
          this.emit({ type: "run:status", runId: this.deps.runId, label: `✓ ${claimed.title}` });
        }
      } else {
        this.board.transitionTask(claimed.id, "review", "needs_you", { verifyResult: verdict.reason });
        this.audit(mission.id, claimed.id, "reviewer", "verification_failed", { reason: verdict.reason });
        this.emit({
          type: "run:status",
          runId: this.deps.runId,
          label: `⚠ ${claimed.title} failed verification — needs you`,
        });
      }
      this.boardUpdate(mission.id);

      // A needs_you card halts the line — the user decides retry/override.
      const after = this.board.getTask(claimed.id);
      if (after?.status === "needs_you") {
        this.board.updateMission(mission.id, { status: "needs_you" });
        return {
          outcome: "needs_you",
          missionId: mission.id,
          title: mission.title,
          summary: `"${claimed.title}" needs your input: ${verdict.reason}`,
        };
      }
    }
  }

  // ---- Public entry points -----------------------------------------------------------------

  /** New mission: Team Lead decomposes → materialize → process board. */
  async run(opts: BuilderRunOptions): Promise<BuilderRunResult> {
    const preset = getPreset(opts.presetId ?? "dev-crew") ?? getPreset("dev-crew")!;
    const { plan, mission, tokens } = await this.decompose(opts.prompt, preset, opts.history);

    if (plan.intent === "chat" && !plan.needsClarification) {
      this.board.updateMission(mission.id, { status: "done" });
      return { outcome: "clarify", missionId: mission.id, title: plan.title, question: undefined };
    }
    if (plan.needsClarification && plan.question) {
      this.board.updateMission(mission.id, { status: "done" });
      return { outcome: "clarify", missionId: mission.id, title: plan.title, question: plan.question };
    }

    // Replace the placeholder mission with the real materialized one.
    this.board.updateMission(mission.id, { title: plan.title, tokenBudget: opts.tokenBudget ?? 0 });
    this.board.writeMemory(mission.id, "goal", opts.prompt, "lead");
    if (plan.constraints.length) {
      this.board.writeMemory(mission.id, "constraints", plan.constraints.map((c, i) => `${i + 1}. ${c}`).join("\n"), "lead");
    }
    plan.tasks.slice(0, MAX_FAN_OUT).forEach((t, i) => {
      this.board.createTask({
        missionId: mission.id,
        title: t.title.slice(0, 140),
        description: t.description ?? "",
        assignee: t.assignee,
        verifyCmd: cleanVerifyCmd(t.verifyCmd),
        sortOrder: i,
      });
    });
    if (!plan.tasks.length) {
      this.board.createTask({ missionId: mission.id, title: "Deliver the request", description: opts.prompt, assignee: "builder", sortOrder: 0 });
    }
    this.audit(mission.id, null, "lead", "mission_created", { title: plan.title, preset: preset.id });
    this.addTokens(tokens, this.board.getMission(mission.id)!);
    this.boardUpdate(mission.id);

    const result = await this.processMission(this.board.getMission(mission.id)!);
    if (result.outcome === "completed" && result.deliverable) result.deliverable = result.deliverable;
    return result;
  }

  /** Resume a paused/needs_you/failed mission (or continue an interrupted one). */
  async resume(missionId: string): Promise<BuilderRunResult> {
    const mission = this.board.getMission(missionId);
    if (!mission) return { outcome: "error", title: "Unknown mission", error: `No mission ${missionId}` };
    // User-driven retry of needs_you cards stays in needs_you unless overridden —
    // resume only continues backlog work; needs_you cards block until resolved.
    return this.processMission(mission);
  }
}

/** Convenience wrapper matching runChat's call shape. */
export async function runBuilderMission(
  deps: BuilderEngineDeps,
  opts: BuilderRunOptions,
): Promise<BuilderRunResult> {
  return new BuilderEngine(deps).run(opts);
}
