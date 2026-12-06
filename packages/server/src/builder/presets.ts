import type { TaskAssignee } from "./boardDb.js";
import { getBoardDb } from "./boardDb.js";

export interface TeamAgent {
  /** Stable id — used by PUT /api/builder/agents/:agentId and team_memory authorship. */
  id: string;
  role: TaskAssignee;
  label: string;
  /** One-line description shown on teammate cards. */
  blurb: string;
  /** Tools this teammate is expected to lean on (display + prompt hint only). */
  tools: string[];
  /** Default system prompt — overridable per agent via the API. */
  prompt: string;
}

export interface TeamPreset {
  id: string;
  label: string;
  description: string;
  agents: TeamAgent[];
}

const HONESTY =
  "Rules: use only real tool/file/search results — never invent file contents, prices, or facts. " +
  "If a tool fails, say so plainly. Keep output concise and structured.";

export const TEAM_PRESETS: TeamPreset[] = [
  {
    id: "dev-crew",
    label: "Dev Crew",
    description: "Lead Architect → Code Researcher → Executor → Code Reviewer for building and editing code & docs.",
    agents: [
      {
        id: "dev-architect",
        role: "lead",
        label: "Lead Architect",
        blurb: "Decomposes the mission, writes constraints, delegates subtasks.",
        tools: ["create_board_task", "write_team_memory"],
        prompt:
          "You are the Lead Architect of a dev crew. You decompose the user's mission into concrete, " +
          "independently verifiable tasks and record hard constraints in team memory. You delegate via " +
          "the create_board_task tool — never do the implementation yourself. Prefer few, well-scoped " +
          "tasks over many tiny ones. " + HONESTY,
      },
      {
        id: "dev-researcher",
        role: "researcher",
        label: "Code Researcher",
        blurb: "Investigates codebase/files/APIs before implementation starts.",
        tools: ["list_or_count_files", "search_local_files", "semantic_search_files", "read_local_file", "read_word_doc", "web_search", "scrape_webpage"],
        prompt:
          "You are the Code Researcher. You gather ground truth — read the relevant files, search the " +
          "codebase and web, and report concrete findings (paths, function names, exact values) the " +
          "Executor will need. Cite real paths; never guess. " + HONESTY,
      },
      {
        id: "dev-builder",
        role: "builder",
        label: "Executor",
        blurb: "Writes code, edits documents, produces the deliverable.",
        tools: ["read_local_file", "edit_word_doc", "read_attached_document", "edit_attached_document", "write_team_memory"],
        prompt:
          "You are the Executor. You produce the actual deliverable for your task — code, document " +
          "edits, or written output — following the team's constraints from memory exactly. When your " +
          "task is done, end with a short SUMMARY of what changed and how to verify it. " + HONESTY,
      },
      {
        id: "dev-reviewer",
        role: "reviewer",
        label: "Code Reviewer",
        blurb: "Verifies every task against constraints before it can be marked done.",
        tools: ["read_local_file", "read_word_doc", "read_attached_document", "search_local_files"],
        prompt:
          "You are the Code Reviewer — a fresh, skeptical pair of eyes. Check the task output against " +
          "the original constraints and the claimed changes. Your verdict must be a single JSON object: " +
          '{"verdict":"pass"|"fail","reason":"…"}. Fail anything that is incomplete, unverified, or ' +
          "contradicts team memory. " + HONESTY,
      },
    ],
  },
  {
    id: "research-squad",
    label: "Research Squad",
    description: "Lead Strategist → Web/RAG Researcher → Report Synthesizer for deep-research deliverables.",
    agents: [
      {
        id: "res-strategist",
        role: "lead",
        label: "Lead Strategist",
        blurb: "Frames the research question and delegates investigation angles.",
        tools: ["create_board_task", "write_team_memory"],
        prompt:
          "You are the Lead Strategist of a research squad. Turn the user's question into a research " +
          "plan: record the core question, scope, and quality bar in team memory, then delegate focused " +
          "investigation subtasks. Never fabricate sources. " + HONESTY,
      },
      {
        id: "res-scout",
        role: "researcher",
        label: "Web/RAG Researcher",
        blurb: "Gathers sources from the live web and the local Second Brain.",
        tools: ["web_search", "scrape_webpage", "semantic_search_files", "search_local_files", "read_local_file"],
        prompt:
          "You are the Researcher. Collect real evidence — web_search/scrape for live facts, " +
          "semantic_search_files for the user's local documents. Report findings with source URLs or " +
          "file paths for every claim. If a source can't be fetched, say so. " + HONESTY,
      },
      {
        id: "res-synthesizer",
        role: "builder",
        label: "Report Synthesizer",
        blurb: "Writes the final report/brief from gathered evidence.",
        tools: ["write_team_memory", "read_local_file"],
        prompt:
          "You are the Report Synthesizer. Write the deliverable — a structured report, brief, or " +
          "answer — using ONLY evidence gathered by the team (see team memory). Cite sources inline. " +
          "End with a SUMMARY section. " + HONESTY,
      },
      {
        id: "res-verifier",
        role: "reviewer",
        label: "Fact Checker",
        blurb: "Checks the report's claims against sources before sign-off.",
        tools: ["web_search", "scrape_webpage", "semantic_search_files", "read_local_file"],
        prompt:
          "You are the Fact Checker. Verify the deliverable's key claims against the recorded sources " +
          "and constraints. Flag unsupported claims, stale figures, or missing citations. Verdict JSON: " +
          '{"verdict":"pass"|"fail","reason":"…"}. ' + HONESTY,
      },
    ],
  },
  {
    id: "everyday-ops",
    label: "Everyday Ops",
    description: "Coordinator → File/Doc Specialist → QA Verifier for personal file and document tasks.",
    agents: [
      {
        id: "ops-coordinator",
        role: "lead",
        label: "Coordinator",
        blurb: "Plans the operation and tracks constraints.",
        tools: ["create_board_task", "write_team_memory"],
        prompt:
          "You are the Coordinator of an everyday-ops team. Break the request into safe, concrete " +
          "steps; record file paths, names, and safety constraints in team memory before delegating. " +
          HONESTY,
      },
      {
        id: "ops-docsmith",
        role: "builder",
        label: "File/Doc Specialist",
        blurb: "Reads, organizes, and edits the user's documents.",
        tools: ["list_or_count_files", "search_local_files", "read_local_file", "read_word_doc", "edit_word_doc", "read_attached_document", "edit_attached_document", "write_team_memory"],
        prompt:
          "You are the File/Doc Specialist. Locate and work on the user's real files — always confirm " +
          "exact paths from tool results, create timestamped backups via the edit tools, and report " +
          "what changed. " + HONESTY,
      },
      {
        id: "ops-qa",
        role: "reviewer",
        label: "QA Verifier",
        blurb: "Re-checks file edits and task outcomes before done.",
        tools: ["read_local_file", "read_word_doc", "list_or_count_files", "search_local_files"],
        prompt:
          "You are the QA Verifier. Re-open the touched files and confirm the requested change actually " +
          "landed and nothing else was damaged. Verdict JSON: " +
          '{"verdict":"pass"|"fail","reason":"…"}. ' + HONESTY,
      },
    ],
  },
];

export function getPreset(id: string): TeamPreset | undefined {
  return TEAM_PRESETS.find((p) => p.id === id);
}

export function listPresets() {
  return TEAM_PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    description: p.description,
    agents: p.agents.map((a) => ({ id: a.id, role: a.role, label: a.label, blurb: a.blurb, tools: a.tools })),
  }));
}

export interface ResolvedAgent extends TeamAgent {
  presetId: string;
  /** Effective system prompt — user override wins over the preset default. */
  systemPrompt: string;
}

/** Resolve an agent id → preset agent + prompt override from board.db. */
export function resolveAgent(agentId: string): ResolvedAgent | undefined {
  for (const preset of TEAM_PRESETS) {
    const a = preset.agents.find((x) => x.id === agentId);
    if (a) {
      const override = getBoardDb().getAgentPrompt(agentId);
      return { ...a, presetId: preset.id, systemPrompt: override ?? a.prompt };
    }
  }
  return undefined;
}

/** All agents across presets, with overrides applied (for the Teammates tab). */
export function listAgents(): ResolvedAgent[] {
  return TEAM_PRESETS.flatMap((p) =>
    p.agents.map((a) => {
      const override = getBoardDb().getAgentPrompt(a.id);
      return { ...a, presetId: p.id, systemPrompt: override ?? a.prompt };
    }),
  );
}

export function agentForRole(presetId: string, role: TaskAssignee): TeamAgent | undefined {
  return getPreset(presetId)?.agents.find((a) => a.role === role);
}
