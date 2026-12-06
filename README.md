# localcrew

A zero-dependency, one-command local multi-agent desktop web app. `npx localcrew`
detects your hardware, downloads the right local GGUF model (or connects an
OpenRouter/OpenAI-compatible API key), loads it with `node-llama-cpp`, and opens
a LibreChat-style 3-agent workspace in your browser — no Ollama, no Docker, no
MongoDB, no Python, no sign-ins.

```
[ npx localcrew ] → detect hardware → pick brain (local GGUF or API key)
→ three lifecycle modes: Q&A / Agent / Builder (3 sub-agents in a side pane)
→ live token streaming over SSE → chats + agent notes persist to
~/.localcrew/workspace/
```

## Quickstart

```bash
npm install
npm run build
npm start          # → http://localhost:4123 (auto-opens your browser)
```

For development with hot reload:

```bash
npm run dev        # server (tsx watch :4123) + web (vite :5173, /api proxied)
```

Requires Node.js ≥ 22.13 (uses built-in `node:sqlite` — zero native deps).

## Packages

| Package             | Purpose |
|---------------------|---------|
| `packages/cli`      | `npx` entrypoint. Initializes `~/.localcrew/`, finds a free port (4123+), starts the server, opens the browser. Flags: `--port=`, `--no-browser`. |
| `packages/server`   | Fastify + SSE backend. Hardware detection, RAM-based model tier matrix, resumable HF GGUF downloader, hybrid `LLMProvider` layer (local `node-llama-cpp` + OpenRouter), 3-agent orchestrator, filesystem workspace, SQLite persistence. |
| `packages/web`      | React + Vite + Tailwind + Lucide UI styled after LibreChat: collapsible rail (chats + notes nav), top-bar brain & model selectors, segmented Q&A/Agent/Builder mode toggle, VS Code-style right sub-agent pane, dark/light mode, setup modal, notes browser. |

## Lifecycle modes

`POST /api/chat/stream` accepts `mode: "qa" | "agent" | "builder"` over the
active `LLMProvider`:

- **Q&A** — one fast conversational turn; no tasks, no notes, no sub-agents.
- **Agent** — one structured autonomous turn (asks a brief clarifying question
  only if critical info is missing); the deliverable is saved as a Markdown note.
- **Builder** — a durable, board-driven team studio: the Team Lead decomposes
  the request into a mission on a persistent SQLite board (`~/.localcrew/board.db`),
  specialist teammates (Researcher / Builder / Reviewer) claim cards atomically,
  share `team_memory`, and every card passes a Reviewer verification gate before
  Done — failures become **Needs You** cards with Retry / Approve / Override.
  Guardrails are enforced in code (depth ≤ 2, fan-out ≤ 6, ≤ 12 tasks, token
  budget auto-pause). The right pane shows a live 4-tab Team Board (Kanban /
  Thinking / Memory / Teammates with 1-on-1 chat) across three presets — Dev
  Crew, Research Squad, Everyday Ops. Missions survive restarts and resume via
  `POST /api/builder/missions/:id/resume`; the polished output is posted to the
  main chat and saved as a Markdown note.

Durable artifacts (messages, tasks, chats, notes) go over the `GET /api/events` bus.

## Hybrid brains

- **Local:** one `.gguf` loaded via `node-llama-cpp`, hot-swappable.
- **OpenRouter / OpenAI-compatible:** API key + model id + base URL stored in
  `~/.localcrew/config.json` (set in the UI Settings modal). Switch brains any
  time from the top-bar selector — no restart needed.

## Local workspace

`~/.localcrew/workspace/` (customizable in Settings):

- `chats/` — every conversation persisted as JSON + index; sessions reload into
  the left rail automatically.
- `notes/YYYY-MM-DD-<slug>.md` — after every completed crew run, a Markdown note
  with YAML frontmatter (`title`, `date`, `agents_involved`, `model_used`,
  `session_id`, `tags`) is saved automatically and browsable in the Notes view
  (search, tag/date filters, copy/export, reveal-in-folder).

## Model tier matrix

| Hardware | Recommended | Also selectable |
|---|---|---|
| < 8 GB RAM | Gemma 3 4B (Q4_K_M, ~2.8 GB) | — |
| 8–15 GB RAM | Gemma 4 E4B (Q4_K_M, ~5.1 GB) | 4B |
| 16–23 GB RAM | Gemma 4 12B (Q4_K_M, ~6.6 GB) | 4B, E4B, 26B-A4B MoE (20 GB+) |
| ≥ 24 GB RAM | Gemma 4 26B A4B MoE (Q4_K_M, ~15.9 GB) | all of the above + 31B Dense (~18.3 GB) |

Model URLs live in one registry — `packages/server/src/models.config.ts` —
using public Gemma IT GGUFs for now. To ship custom fine-tuned models,
update `url` / `fileName` / `sha256` there.

## API sketch

- `GET /api/hardware` — specs + tier selection + model cards
- `GET /api/events` — global SSE bus (downloads, engine, agent messages, tasks, chats, notes, providers)
- `POST /api/chat/stream` — run the crew; response is a run-scoped SSE stream
- `GET/POST /api/provider` — list/switch brains · `GET/POST /api/settings`
- `POST /api/models/download` / `switch` / `unload`
- `GET /api/chats` · `GET/DELETE /api/chats/:id`
- `GET /api/notes?q=&tag=&date=` · `GET /api/notes/:file` · `POST /api/workspace/reveal`
- `GET /api/tasks` · `PATCH /api/tasks/:id` · `GET /api/messages`

## Environment

- `LOCALCREW_HOME` — state dir (default `~/.localcrew`)
- `LOCALCREW_PORT` — preferred port (default `4123`)
- `LOCALCREW_NO_BROWSER=1` — don't auto-open the browser

## Tests

```bash
npm test   # vitest — tier matrix, DB, orchestrator state machine, workspace persistence
```
