<div align="center">

# LocalCrew

**Zero-dependency, privacy-first local AI workspace & 3-agent team studio.**<br>
Run Gemma locally via `node-llama-cpp`—no Ollama, no Docker, no Python.

[![npm version](https://img.shields.io/npm/v/localcrew.svg)](https://www.npmjs.com/package/localcrew)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/baddamsanni/LocalCrew/actions/workflows/ci.yml/badge.svg)](https://github.com/baddamsanni/LocalCrew/actions/workflows/ci.yml)

```bash
npx localcrew@latest
```

Opens at http://localhost:4123 in under 60 seconds.

<!-- Demo assets are intentionally commented out until recorded. See the Demo section below. -->

</div>

## Why LocalCrew?

Most local AI tools make you install Ollama, Docker, and Python, then leave you with a plain chat box. LocalCrew ships as a single Node.js/TypeScript command that turns your machine into a private, everyday AI workstation:

- **One-command setup:** Hardware-aware GGUF model recommendations (`node-llama-cpp` + Metal GPU acceleration), plus plug-and-play support for any local `.gguf` file on disk.
- **Strict local-brain privacy lock:** Switch freely between local Gemma weights and Cloud APIs (OpenRouter, OpenAI, Anthropic, Gemini). The instant a Cloud API is active, local filesystem, document, RAM, and device tools are automatically locked and stripped.
- **Builder team studio:** A durable SQLite Kanban board (Needs You → Backlog → In Progress → Review → Done) with code-enforced delegation limits, shared `team_memory`, and mandatory verification gates—all running on a single loaded model in RAM.
- **Local “Second Brain”:** Incrementally indexes allowlisted folders (`.md`, `.txt`, `.pdf`, `.docx`, `.csv`, `.json`) with SQLite FTS5 for offline semantic + keyword search.
- **Word & PDF editing:** Paragraph-indexed `.docx` XML patching preserves fonts and styles (with optional Tracked Changes and timestamped backups), plus 2-track PDF editing and side-by-side diffs.
- **Universal “Boss Alert” watchdog:** Never stops silently. Classifies every non-normal stop (`max_tokens`, `context_full`, `premature_stop`, `stream_timeout_or_stall`) with 1-click Continue, Compact & Retry, or Retry.
- **Cross-device mobile bridges:** Pull desktop files to your phone over a Bearer-authenticated Remote MCP server (with 15-minute signed download links) or Telegram Bridge.

## Demo

Place public launch media in `assets/` and uncomment the slots that match your files:

```markdown
![LocalCrew home screen](assets/home.png)
![Builder board](assets/builder-board.png)
![LocalCrew 30-second demo](assets/demo.gif)
```

<!-- MP4 alternative:
<video src="assets/demo.mp4" controls width="720"></video>
-->

## How LocalCrew Compares

| Feature | LocalCrew | Ollama + Open WebUI | LM Studio | Claude Desktop |
|---|---:|---:|---:|---:|
| 1-command `npx` install (no Docker/Python) | ✅ | ❌ | ❌ | ❌ |
| Built-in 3-agent Kanban Builder Board | ✅ | ❌ | ❌ | ❌ |
| Auto local-tool lockout on Cloud API switch | ✅ | ❌ | ❌ | ❌ |
| Local SQLite Second Brain (RAG over folders) | ✅ | Partial | ❌ | ❌ |
| In-place `.docx` / `.pdf` editing + diffs | ✅ | ❌ | ❌ | ❌ |
| Remote Mobile MCP + signed download links | ✅ | ❌ | ❌ | ❌ |

## Quickstart

```bash
npx localcrew@latest
```

1. **Auto-detect hardware:** LocalCrew inspects your RAM and recommends the right Gemma GGUF quantization—or auto-discovers `.gguf` files already in `~/.localcrew/models/` and `~/Downloads/`.
2. **Pick your mode:**
   - **Q&A** — fast single-turn answers with live web search and local Second Brain lookup.
   - **Agent** — multi-step tool execution with human-in-the-loop Approve / Deny cards.
   - **Builder** — durable 3-agent Kanban board (Dev Crew, Research Squad, Everyday Ops) with automatic Markdown reports saved to `~/.localcrew/workspace/notes/`.
3. **Run 1-click everyday skills:** Launch built-in workflows—Tailor Resume `.docx`, PDF Red-Flag Checker, Tidy Downloads, Deep Research Dossier, and Daily Briefing—from the home screen.

## Contribute a Skill in 1 PR

Everyday workflows live as plain Markdown files in `skills/` (and user overrides in `~/.localcrew/skills/`). Add a new skill by opening a PR with a single `.md` file:

```markdown
---
id: my-workflow
title: My Everyday Workflow
description: Short description of what this skill does.
mode: Agent
requiresLocalBrain: true
inputs:
  - name: targetFile
    label: File name
    type: text
    required: true
---
Locate {{targetFile}} in my workspace, summarize the key action items, and save a clean note.
```

## Documentation

- [Architecture](docs/architecture.md) — monorepo layout, orchestration, SSE events, tools, connectors, privacy invariants, and persistence.
- [Crew Capabilities](docs/crew-capabilities.md) — execution modes, agent roles, connectors, document tooling, and skills.
- [Benchmarks & Release QA](docs/benchmarks.md) — scrubbed performance measurements and release verification summary.
- [Contributing](CONTRIBUTING.md) — local setup, pull requests, and how to add a Markdown skill.

## Local Development

```bash
git clone https://github.com/baddamsanni/LocalCrew.git
cd LocalCrew
npm install
npm run build
npm test
npm start
```

Requires Node.js 22.13 or newer.

## License

MIT © LocalCrew Contributors
