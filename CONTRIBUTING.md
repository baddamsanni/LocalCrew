# Contributing to LocalCrew

Thanks for helping improve LocalCrew. Please keep changes focused, privacy-preserving, and covered by tests where practical.

## Local development setup

Requirements: Node.js 22.13 or newer and npm.

```bash
git clone https://github.com/baddamsanni/LocalCrew.git
cd LocalCrew
npm install
npm run build
npm test
npm start
```

For hot-reload development:

```bash
npm run dev
```

Before opening a pull request, run:

```bash
npm run typecheck
npm run build
npm test
```

## Add a Markdown skill

Everyday workflows are plain Markdown files in `skills/`. To contribute one:

1. Copy an existing file in `skills/` or start from the template below.
2. Use a unique lowercase `id`.
3. Keep the workflow useful for everyday local tasks.
4. Set `requiresLocalBrain: true` whenever the workflow needs local files, documents, device state, or the Second Brain index.
5. Run `npm test` so the skill parser and registry tests validate the file.
6. Open a PR containing the new `.md` file and any tests/docs that need to change with it.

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

## Privacy expectations

- Local files and device tools must remain unavailable to cloud providers unless the user explicitly attaches or approves specific content.
- Do not commit `.env` files, API keys, local databases, personal documents, or machine-specific paths.
- Prefer allowlisted, least-privilege file access and clear human approval boundaries.
