import crypto from "node:crypto";
import type { GbnfJsonSchema } from "node-llama-cpp";
import type { ChatMessage } from "../engine.js";
import type { LLMProvider } from "../providers/types.js";
import {
  AGENT_PROMPTS,
  BUILDER_TURN_PROMPT,
  COORDINATOR_PLAN_PROMPT,
  COORDINATOR_SYNTH_PROMPT,
  STRATEGIST_TURN_PROMPT,
  type AgentKind,
} from "./prompts.js";

export type CrewEvent =
  | { type: "run:started"; runId: string; sessionId: string; taskId: number }
  | { type: "agent:status"; runId: string; agent: AgentKind; status: "thinking" | "writing" | "done" }
  | { type: "agent:token"; runId: string; agent: AgentKind; text: string }
  | { type: "agent:handoff"; runId: string; from: AgentKind; to: AgentKind; summary: string; items?: string[] }
  | { type: "run:done"; runId: string; sessionId: string; outcome: "completed" | "clarify" | "error"; noteFile?: string; error?: string };

export interface Subtask {
  title: string;
  detail?: string;
  assignee?: "strategist" | "builder";
}

export interface PlanOutput {
  needsClarification: boolean;
  question?: string;
  title: string;
  tags: string[];
  subtasks: Subtask[];
}

export interface CrewRunResult {
  outcome: "completed" | "clarify" | "error";
  title: string;
  tags: string[];
  agentsInvolved: AgentKind[];
  plan?: PlanOutput;
  brief?: string;
  deliverable?: string;
  final?: string;
  error?: string;
}

export interface CrewRunOptions {
  runId?: string;
  sessionId: string;
  taskId: number;
  prompt: string;
  /** Earlier user/assistant messages from the same session (already trimmed). */
  history: ChatMessage[];
  provider: LLMProvider;
  /** Run-scoped SSE events (tokens, handoffs, status). */
  emit: (evt: CrewEvent) => void;
  /** Persist a finished agent message (session file + DB + global bus). */
  recordMessage: (agent: AgentKind | "system", content: string) => void;
}

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    needsClarification: { type: "boolean" },
    question: { type: "string" },
    title: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    subtasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          detail: { type: "string" },
          assignee: { type: "string", enum: ["strategist", "builder"] },
        },
        required: ["title"],
      },
    },
  },
  required: ["needsClarification", "title", "subtasks"],
} as unknown as GbnfJsonSchema;

const MAX_TOKENS = { plan: 512, turn: 2048, synth: 1024 };
const HISTORY_TURNS = 12;

/** Extract and parse the first JSON object in model output. */
function parsePlan(text: string): PlanOutput | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Partial<PlanOutput>;
    return {
      needsClarification: Boolean(raw.needsClarification),
      question: typeof raw.question === "string" ? raw.question : undefined,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Untitled task",
      tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 4) : [],
      subtasks: Array.isArray(raw.subtasks)
        ? raw.subtasks
            .filter((s): s is Subtask => typeof s === "object" && s !== null && typeof (s as Subtask).title === "string")
            .slice(0, 6)
        : [],
    };
  } catch {
    return null;
  }
}

function fallbackPlan(prompt: string): PlanOutput {
  return {
    needsClarification: false,
    title: prompt.split(/\s+/).slice(0, 8).join(" ").slice(0, 60) || "Untitled task",
    tags: [],
    subtasks: [
      { title: "Plan the approach", assignee: "strategist" },
      { title: prompt, detail: "Produce the full deliverable", assignee: "builder" },
    ],
  };
}

/**
 * The 3-agent crew state machine:
 *   Coordinator (plan/clarify) → Strategist (brief) → Builder (deliverable)
 *   → Coordinator (synthesis).
 * All turns go through one shared LLMProvider — one model in RAM when local.
 */
export async function runCrew(opts: CrewRunOptions): Promise<CrewRunResult> {
  const runId = opts.runId ?? crypto.randomUUID();
  const { provider, emit, recordMessage, sessionId, taskId } = opts;
  const agentsInvolved: AgentKind[] = [];

  const result: CrewRunResult = {
    outcome: "error",
    title: "Untitled task",
    tags: [],
    agentsInvolved,
  };

  emit({ type: "run:started", runId, sessionId, taskId });

  if (!provider.isReady()) {
    result.error = provider.readyHint() ?? "Provider not ready";
    recordMessage("system", `Cannot run crew: ${result.error}`);
    emit({ type: "run:done", runId, sessionId, outcome: "error", error: result.error });
    return result;
  }

  const status = (agent: AgentKind, s: "thinking" | "writing" | "done") =>
    emit({ type: "agent:status", runId, agent, status: s });
  const handoff = (from: AgentKind, to: AgentKind, summary: string, items?: string[]) =>
    emit({ type: "agent:handoff", runId, from, to, summary, items });

  /** Run one agent turn; streams tokens when `stream` is set. */
  const turn = async (
    agent: AgentKind,
    systemPrompt: string,
    messages: ChatMessage[],
    opts2: { schema?: GbnfJsonSchema; stream?: boolean; maxTokens?: number; record?: boolean },
  ): Promise<string> => {
    if (!agentsInvolved.includes(agent)) agentsInvolved.push(agent);
    status(agent, "thinking");
    let acc = "";
    let streamed = false;
    const text = await provider.generateTurn({
      systemPrompt: `${AGENT_PROMPTS[agent].system}\n\n${systemPrompt}`,
      messages,
      jsonSchema: opts2.schema,
      maxTokens: opts2.maxTokens,
      onToken: opts2.stream
        ? (t) => {
            if (!streamed) {
              streamed = true;
              status(agent, "writing");
            }
            acc += t;
            emit({ type: "agent:token", runId, agent, text: t });
          }
        : undefined,
    });
    status(agent, "done");
    const output = acc || text;
    if (opts2.record !== false) recordMessage(agent, output);
    return output;
  };

  try {
    // 1) Coordinator: interpret + plan (or ask a clarifying question).
    const planText = await turn("coordinator", COORDINATOR_PLAN_PROMPT, opts.history.slice(-HISTORY_TURNS).concat({
      role: "user",
      content: opts.prompt,
    }), { schema: PLAN_SCHEMA, maxTokens: MAX_TOKENS.plan, record: false });

    const plan = parsePlan(planText) ?? fallbackPlan(opts.prompt);
    result.plan = plan;
    result.title = plan.title;
    result.tags = plan.tags.length ? plan.tags : ["crew-run"];

    if (plan.needsClarification && plan.question) {
      status("coordinator", "done");
      recordMessage("coordinator", plan.question);
      result.outcome = "clarify";
      result.final = plan.question;
      emit({ type: "run:done", runId, sessionId, outcome: "clarify" });
      return result;
    }

    recordMessage("coordinator", `Plan: ${plan.title} — ${plan.subtasks.length} subtask(s).`);
    handoff("coordinator", "strategist", plan.title, plan.subtasks.map((s) => s.title));

    // 2) Strategist: execution brief.
    const brief = await turn(
      "strategist",
      STRATEGIST_TURN_PROMPT,
      [
        {
          role: "user",
          content: `Goal: ${opts.prompt}\n\nSubtasks:\n${plan.subtasks.map((s, i) => `${i + 1}. [${s.assignee ?? "builder"}] ${s.title}${s.detail ? ` — ${s.detail}` : ""}`).join("\n")}`,
        },
      ],
      { stream: true, maxTokens: MAX_TOKENS.turn },
    );
    result.brief = brief;
    handoff("strategist", "builder", "Execution brief ready");

    // 3) Builder: deliverable.
    const deliverable = await turn(
      "builder",
      BUILDER_TURN_PROMPT,
      [
        {
          role: "user",
          content: `Goal: ${opts.prompt}\n\nExecution brief:\n${brief}`,
        },
      ],
      { stream: true, maxTokens: MAX_TOKENS.turn },
    );
    result.deliverable = deliverable;
    handoff("builder", "coordinator", "Deliverable ready for synthesis");

    // 4) Coordinator: synthesize the final human-friendly answer.
    const final = await turn(
      "coordinator",
      COORDINATOR_SYNTH_PROMPT,
      [
        {
          role: "user",
          content: `Original request: ${opts.prompt}\n\nDeliverable produced by the Builder:\n${deliverable}`,
        },
      ],
      { stream: true, maxTokens: MAX_TOKENS.synth },
    );
    result.final = final;
    result.outcome = "completed";
    emit({ type: "run:done", runId, sessionId, outcome: "completed" });
    return result;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    recordMessage("system", `Crew run failed: ${result.error}`);
    emit({ type: "run:done", runId, sessionId, outcome: "error", error: result.error });
    return result;
  }
}
