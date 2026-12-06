import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOME_DIR } from "./paths.js";

/**
 * 1-Click Skills — shareable Markdown workflow definitions.
 *
 * Built-ins live in the repo-root `skills/*.md`; user skills live in
 * `~/.localcrew/skills/*.md` and override built-ins with the same `id`.
 * Each file is YAML frontmatter + a prompt template body using `{{var}}`
 * placeholders filled by the skill's declared `inputs`.
 */

export type SkillMode = "qa" | "agent" | "builder";

export interface SkillInputDef {
  name: string;
  label?: string;
  /** "url" | "text" | "file" | free-form — UI hint only. */
  type?: string;
  required?: boolean;
  default?: string;
}

export interface Skill {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  mode: SkillMode;
  requiresLocalBrain: boolean;
  inputs: SkillInputDef[];
  /** Prompt template — `{{name}}` placeholders interpolate from inputs. */
  prompt: string;
  /** True for repo-shipped skills, false for ~/.localcrew/skills/*. */
  builtin: boolean;
  custom: boolean;
  /** Source .md path (for "open in editor" / debugging). */
  file: string;
}

const MODE_MAP: Record<string, SkillMode> = {
  "q&a": "qa",
  qa: "qa",
  question: "qa",
  agent: "agent",
  builder: "builder",
};

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Locate the repo-root skills dir (works from src/ and compiled dist/). */
export function builtinSkillsDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../skills"), // packages/server/{src,dist} → repo root
    path.resolve(process.cwd(), "skills"),
    path.resolve(process.cwd(), "../skills"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).some((f) => f.endsWith(".md"))) return dir;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

export const userSkillsDir = () => path.join(HOME_DIR, "skills");

/** Minimal YAML-subset parser — flat `key: value` + `inputs:` list of objects. */
function parseScalar(raw: string): string | number | boolean {
  const v = raw.trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v.replace(/^["']|["']$/g, "");
}

/** Parse the frontmatter block into a flat record + inputs array. */
export function parseFrontmatter(yaml: string): { meta: Record<string, unknown>; inputs: SkillInputDef[] } {
  const meta: Record<string, unknown> = {};
  const inputs: SkillInputDef[] = [];
  let inInputs = false;
  let current: SkillInputDef | undefined;

  for (const rawLine of yaml.split("\n")) {
    const line = rawLine.replace(/\t/g, "  ");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      inInputs = false;
      current = undefined;
      const m = trimmed.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (!m) continue;
      const [, key, val] = m;
      if (key === "inputs") {
        inInputs = true;
        meta.inputs = inputs;
        continue;
      }
      meta[key] = val === "" ? undefined : parseScalar(val);
      continue;
    }

    if (inInputs) {
      // `- name: x` starts an input; indented `key: value` lines extend it.
      const item = trimmed.match(/^-\s+([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (item && indent <= 2) {
        current = { name: String(parseScalar(item[2])) };
        inputs.push(current);
        continue;
      }
      const kv = trimmed.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (kv && current) {
        const [, key, val] = kv;
        (current as unknown as Record<string, unknown>)[key] = val === "" ? undefined : parseScalar(val);
      }
    }
  }
  return { meta, inputs };
}

/** Parse a full skill .md file → Skill, or throw with a readable error. */
export function parseSkillMarkdown(text: string, file: string, builtin: boolean): Skill {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error(`${file}: missing YAML frontmatter (--- … ---)`);
  const { meta, inputs } = parseFrontmatter(m[1]);
  const id = String(meta.id ?? "").trim();
  if (!ID_RE.test(id)) throw new Error(`${file}: invalid or missing skill id "${id}"`);
  const modeRaw = String(meta.mode ?? "Q&A").trim();
  const mode = MODE_MAP[modeRaw.toLowerCase()] ?? "qa";
  const prompt = m[2].trim();
  if (!prompt) throw new Error(`${file}: skill body is empty`);
  return {
    id,
    title: String(meta.title ?? id),
    description: meta.description ? String(meta.description) : undefined,
    icon: meta.icon ? String(meta.icon) : undefined,
    mode,
    requiresLocalBrain: meta.requiresLocalBrain === true,
    inputs: inputs.filter((i) => i.name),
    prompt,
    builtin,
    custom: !builtin,
    file,
  };
}

/** Render Skill → .md file contents (used by POST /api/skills). */
export function renderSkillMarkdown(skill: {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  mode: SkillMode;
  requiresLocalBrain?: boolean;
  inputs?: SkillInputDef[];
  prompt: string;
}): string {
  const modeLabel = skill.mode === "qa" ? "Q&A" : skill.mode === "agent" ? "Agent" : "Builder";
  const lines = ["---", `id: ${skill.id}`, `title: ${skill.title}`];
  if (skill.description) lines.push(`description: ${skill.description}`);
  if (skill.icon) lines.push(`icon: ${skill.icon}`);
  lines.push(`mode: ${modeLabel}`, `requiresLocalBrain: ${skill.requiresLocalBrain === true}`);
  if (skill.inputs?.length) {
    lines.push("inputs:");
    for (const i of skill.inputs) {
      lines.push(`  - name: ${i.name}`);
      if (i.label) lines.push(`    label: ${i.label}`);
      if (i.type) lines.push(`    type: ${i.type}`);
      if (i.required) lines.push("    required: true");
      if (i.default !== undefined) lines.push(`    default: ${i.default}`);
    }
  }
  lines.push("---", "", skill.prompt, "");
  return lines.join("\n");
}

/** `{{name}}` / `{{ name }}` interpolation with input values. */
export function interpolateSkillPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_m, name: string) => vars[name] ?? `{{${name}}}`);
}

export class SkillStore {
  constructor(
    private opts: {
      builtinDir?: () => string | undefined;
      userDir?: () => string;
    } = {},
  ) {}

  private builtinDir(): string | undefined {
    return (this.opts.builtinDir ?? builtinSkillsDir)();
  }

  private userDir(): string {
    return (this.opts.userDir ?? userSkillsDir)();
  }

  private loadDir(dir: string | undefined, builtin: boolean): Skill[] {
    if (!dir) return [];
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
    } catch {
      return [];
    }
    const out: Skill[] = [];
    for (const f of files) {
      const file = path.join(dir, f);
      try {
        out.push(parseSkillMarkdown(fs.readFileSync(file, "utf8"), file, builtin));
      } catch (e) {
        console.error(`[skills] skipping ${file}: ${e instanceof Error ? e.message : e}`);
      }
    }
    return out;
  }

  /** All skills — user skills override built-ins with the same id. */
  list(): Skill[] {
    const byId = new Map<string, Skill>();
    for (const s of this.loadDir(this.builtinDir(), true)) byId.set(s.id, s);
    for (const s of this.loadDir(this.userDir(), false)) byId.set(s.id, s);
    return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
  }

  get(id: string): Skill | undefined {
    return this.list().find((s) => s.id === id);
  }

  /** Persist a custom skill to ~/.localcrew/skills/<id>.md. */
  save(input: {
    id?: string;
    title?: string;
    description?: string;
    icon?: string;
    mode?: SkillMode;
    requiresLocalBrain?: boolean;
    inputs?: SkillInputDef[];
    prompt?: string;
    /** Raw markdown alternative — parsed then re-saved normalized. */
    markdown?: string;
  }): Skill {
    let skill: Skill;
    if (input.markdown) {
      skill = parseSkillMarkdown(input.markdown, "<input>", false);
    } else {
      const id = String(input.id ?? "").trim();
      if (!ID_RE.test(id)) throw new Error(`Invalid skill id "${id}" — use lowercase letters, digits and dashes`);
      if (!input.prompt?.trim()) throw new Error("prompt is required");
      skill = {
        id,
        title: input.title?.trim() || id,
        description: input.description,
        icon: input.icon,
        mode: input.mode ?? "qa",
        requiresLocalBrain: input.requiresLocalBrain === true,
        inputs: (input.inputs ?? []).filter((i) => i.name),
        prompt: input.prompt.trim(),
        builtin: false,
        custom: true,
        file: "",
      };
    }
    const dir = this.userDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${skill.id}.md`);
    fs.writeFileSync(
      file,
      renderSkillMarkdown({
        id: skill.id,
        title: skill.title,
        description: skill.description,
        icon: skill.icon,
        mode: skill.mode,
        requiresLocalBrain: skill.requiresLocalBrain,
        inputs: skill.inputs,
        prompt: skill.prompt,
      }),
    );
    return { ...skill, file, custom: true, builtin: false };
  }

  /** Delete a user-created skill. Built-ins can never be deleted here. */
  remove(id: string): boolean {
    const file = path.join(this.userDir(), `${id}.md`);
    if (!ID_RE.test(id) || !fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  }
}
