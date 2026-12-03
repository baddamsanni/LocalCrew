# localcrew

A zero-dependency, one-command local multi-agent desktop web app. `npx localcrew`
detects your hardware, downloads the right local GGUF model, loads it with
`node-llama-cpp`, and opens a 3-agent workspace in your browser — no Ollama,
no Docker, no Python, no sign-ins.

```
[ npx localcrew ] → detect hardware → pick & download GGUF → load once →
3 agents (Coordinator / Strategist / Builder) share the single model via
role-prompt handoffs → live web UI on localhost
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
| `packages/server`   | Fastify + SSE backend. Hardware detection, RAM-based model tier matrix, resumable HF GGUF downloader, embedded `node-llama-cpp` engine, SQLite persistence. |
| `packages/web`      | React + Vite + Tailwind UI: onboarding (hardware card + model picker + live download progress), top-bar model switcher, 3-agent workspace shell. |

## Model tier matrix

| Hardware | Recommended | Also selectable |
|---|---|---|
| < 16 GB RAM | Gemma 3 4B (Q4_K_M, ~2.8 GB) | — |
| 16 GB Apple Silicon | Gemma 3 12B (Q4_K_M, ~7.8 GB) | 4B, 27B (Q3_K_M ~13.2 GB) |
| 16 GB x64 | Gemma 3 12B | 4B |
| ≥ 24 GB RAM | Gemma 3 27B (Q4_K_M, ~16.5 GB) | 4B, 12B, 27B (Q3) |

Model URLs live in one registry — `packages/server/src/models.config.ts` —
using public Gemma 3 IT GGUFs for now. To ship custom fine-tuned models,
update `url` / `fileName` / `sha256` there.

## API sketch

- `GET /api/hardware` — specs + tier selection + model cards
- `GET /api/events` — SSE stream (download progress, engine status, agent feed, task updates)
- `POST /api/models/download` `{ modelId }` — resumable download
- `POST /api/models/switch` `{ modelId }` — hot-swap the loaded model
- `GET/POST /api/tasks`, `PATCH /api/tasks/:id`
- `POST /api/chat` `{ prompt }` — Step-1 placeholder orchestration (real Coordinator turn once a model is loaded; full 3-agent loop in Step 2)

## Environment

- `LOCALCREW_HOME` — workspace dir (default `~/.localcrew`)
- `LOCALCREW_PORT` — preferred port (default `4123`)
- `LOCALCREW_NO_BROWSER=1` — don't auto-open the browser

## Tests

```bash
npm test   # vitest — RAM/model-selection rules + DB layer
```
