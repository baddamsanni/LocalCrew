import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  interpolateSkillPrompt,
  parseFrontmatter,
  parseSkillMarkdown,
  renderSkillMarkdown,
  SkillStore,
} from "../src/skills.js";

let dir: string;
let builtinDir: string;
let userDir: string;

const SAMPLE = `---
id: tailor-resume
title: Tailor Resume
description: Scrape a job URL and tailor resume.docx.
icon: file-text
mode: Agent
requiresLocalBrain: true
inputs:
  - name: jobUrl
    label: Job Posting URL
    type: url
    required: true
  - name: resumeFile
    label: Resume filename
    type: text
    default: resume.docx
---
Scrape {{jobUrl}}, find {{resumeFile}} in Downloads, tailor it, save a copy.
`;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-skills-"));
  builtinDir = path.join(dir, "builtin");
  userDir = path.join(dir, "user");
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const store = () => new SkillStore({ builtinDir: () => builtinDir, userDir: () => userDir });

describe("parseSkillMarkdown / parseFrontmatter", () => {
  it("parses frontmatter meta + inputs + body", () => {
    const skill = parseSkillMarkdown(SAMPLE, "sample.md", true);
    expect(skill.id).toBe("tailor-resume");
    expect(skill.title).toBe("Tailor Resume");
    expect(skill.mode).toBe("agent");
    expect(skill.requiresLocalBrain).toBe(true);
    expect(skill.inputs).toHaveLength(2);
    expect(skill.inputs[0]).toMatchObject({ name: "jobUrl", required: true, type: "url" });
    expect(skill.inputs[1].default).toBe("resume.docx");
    expect(skill.prompt).toContain("{{jobUrl}}");
    expect(skill.builtin).toBe(true);
    expect(skill.custom).toBe(false);
  });

  it("maps Q&A/Agent/Builder mode labels case-insensitively", () => {
    for (const [label, expected] of [["Q&A", "qa"], ["Agent", "agent"], ["Builder", "builder"], ["qa", "qa"]] as const) {
      const md = SAMPLE.replace("mode: Agent", `mode: ${label}`);
      expect(parseSkillMarkdown(md, "s.md", false).mode).toBe(expected);
    }
  });

  it("rejects missing frontmatter, bad ids and empty bodies", () => {
    expect(() => parseSkillMarkdown("no frontmatter here", "x.md", false)).toThrow(/frontmatter/);
    expect(() => parseSkillMarkdown(SAMPLE.replace("id: tailor-resume", "id: BAD ID!"), "x.md", false)).toThrow(/invalid/i);
    expect(() => parseSkillMarkdown(SAMPLE.replace(/\nScrape[\s\S]*$/, ""), "x.md", false)).toThrow(/empty/);
  });

  it("parseFrontmatter handles flat keys and nested inputs", () => {
    const { meta, inputs } = parseFrontmatter("title: Test\nmode: Builder\nrequiresLocalBrain: true\ninputs:\n  - name: a\n    required: true\n  - name: b\n    default: hi\n");
    expect(meta.title).toBe("Test");
    expect(meta.mode).toBe("Builder");
    expect(meta.requiresLocalBrain).toBe(true);
    expect(inputs).toEqual([
      { name: "a", required: true },
      { name: "b", default: "hi" },
    ]);
  });
});

describe("interpolateSkillPrompt", () => {
  it("replaces {{var}} placeholders, leaves unknown ones intact", () => {
    expect(interpolateSkillPrompt("Scrape {{jobUrl}} for {{name}}", { jobUrl: "https://x.com" })).toBe(
      "Scrape https://x.com for {{name}}",
    );
    expect(interpolateSkillPrompt("Hi {{ name }}!", { name: "sam" })).toBe("Hi sam!");
  });
});

describe("SkillStore — dual-directory loading", () => {
  it("loads built-ins and user skills together", () => {
    fs.writeFileSync(path.join(builtinDir, "builtin-a.md"), SAMPLE);
    fs.writeFileSync(path.join(userDir, "user-b.md"), SAMPLE.replace("id: tailor-resume", "id: user-b"));
    const skills = store().list();
    expect(skills.map((s) => s.id).sort()).toEqual(["tailor-resume", "user-b"]);
    expect(skills.find((s) => s.id === "user-b")?.custom).toBe(true);
  });

  it("user skills override built-ins with the same id", () => {
    fs.writeFileSync(path.join(builtinDir, "same.md"), SAMPLE);
    const override = SAMPLE.replace("title: Tailor Resume", "title: My Override").replace("id: tailor-resume", "id: same");
    fs.writeFileSync(path.join(userDir, "same.md"), override);
    const skills = store().list();
    expect(skills.filter((s) => s.id === "same")).toHaveLength(1);
    expect(skills[0].title).toBe("My Override");
    expect(skills[0].custom).toBe(true);
  });

  it("save() persists a normalized .md and remove() deletes only custom skills", () => {
    const s = store();
    const saved = s.save({ id: "my-skill", title: "My Skill", mode: "agent", prompt: "Do {{thing}} now" });
    expect(saved.custom).toBe(true);
    const file = path.join(userDir, "my-skill.md");
    expect(fs.existsSync(file)).toBe(true);
    // Round-trips through the parser.
    const reloaded = s.get("my-skill");
    expect(reloaded?.prompt).toBe("Do {{thing}} now");
    expect(reloaded?.mode).toBe("agent");
    // Built-in-looking save can't delete a builtin.
    fs.writeFileSync(path.join(builtinDir, "protected.md"), SAMPLE);
    expect(s.remove("tailor-resume")).toBe(false); // builtin id not in userDir
    expect(s.remove("my-skill")).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("save() accepts raw markdown and derives the id from frontmatter", () => {
    const s = store();
    const saved = s.save({ markdown: SAMPLE.replace("id: tailor-resume", "id: from-md") });
    expect(saved.id).toBe("from-md");
    expect(fs.existsSync(path.join(userDir, "from-md.md"))).toBe(true);
  });

  it("rejects invalid ids and empty prompts", () => {
    const s = store();
    expect(() => s.save({ id: "BAD ID", prompt: "x" })).toThrow(/invalid/i);
    expect(() => s.save({ id: "ok-id", prompt: "  " })).toThrow(/prompt/i);
  });

  it("renderSkillMarkdown round-trips through parseSkillMarkdown", () => {
    const md = renderSkillMarkdown({
      id: "rt",
      title: "Round Trip",
      mode: "builder",
      requiresLocalBrain: true,
      inputs: [{ name: "q", label: "Query", required: true }],
      prompt: "Research {{q}} deeply.",
    });
    const skill = parseSkillMarkdown(md, "rt.md", false);
    expect(skill.id).toBe("rt");
    expect(skill.mode).toBe("builder");
    expect(skill.requiresLocalBrain).toBe(true);
    expect(skill.inputs[0]).toMatchObject({ name: "q", required: true, label: "Query" });
    expect(skill.prompt).toBe("Research {{q}} deeply.");
  });
});
