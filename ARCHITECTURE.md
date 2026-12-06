# localcrew — Architecture

Zero-dependency, `npx`-runnable local multi-agent app. A Fastify server serves a
built React SPA and all state lives under `LOCALCREW_HOME` (default
`~/.localcrew/`): `config.json`, `app.db` (sqlite), `models/` (.gguf weights),
`workspace/` (chat sessions, notes, artifacts, docx backups).

## Monorepo

```
packages/cli     npx entry point — bundles the server, spawns it, opens the browser
packages/server  Fastify API, orchestrator, connectors, tool registry, engine
packages/web     React SPA — chat feed, Crew Brain popover, Connectors, Workbench
```

`npm run build` compiles server (`tsc`) and web (`vite`), then
`scripts/copy-web.mjs` copies `web/dist` into `server/dist/web`.

## Request / event flow

`POST /api/chat/stream` runs one turn and answers with an **SSE stream**
(`text/event-stream; charset=utf-8`, `X-Accel-Buffering: no`). Durable changes
also go over the global bus `GET /api/events`.

Client disconnect (Stop button / tab close) aborts the run: the **response**
socket's `close` fires an `AbortController` whose `signal` threads through
`runChat` into every provider `generateTurn` (both `LlamaChatSession.prompt`
and cloud `fetch` accept it — NB: `req.raw` close fires when the request
*body* finishes, not on disconnect). Streamed tokens are persisted with
`stopped: true`; empty turns are skipped, and a `file_ready` card that fired
before the abort is still flushed so downloads aren't lost.

### Run-scoped SSE contract (`CrewEvent`)

| event | payload | meaning |
|---|---|---|
| `run:started` | `runId, sessionId, mode` | turn begins |
| `run:status` | `label` | live activity pills ("Scanning ~/Downloads…") |
| `agent:status` | `agent, status` | thinking / writing / done |
| `agent:token` | `agent, text` | one LLM token delta — never buffered |
| `subagent_assigned` / `subagent_chunk` / `subagent_done` | `subagent, title, text` | legacy sub-agent stream (agent mode helpers) |
| `board_update` | `missionId, board` | full durable board snapshot after every mutation |
| `agent_handoff` | `missionId, agent, taskId, title` | a teammate claimed a board card |
| `teammate_chunk` / `teammate_done` | `missionId, agent, taskId, text/output` | live teammate streaming inside the run |
| `memory_write` | `missionId, key, authorAgent` | shared `team_memory` fact written |
| `verification_result` | `missionId, taskId, passed, reason` | Reviewer verdict per card |
| `approval_required` | `approval{id, tool, summary, detail}` | mutating tool paused — see Approvals |
| `preview` | `preview{kind, path?, backupPath?, beforeText?, afterText?, content?}` | Workbench "Preview & Diff" payload |
| `file_ready` | `file{fileId, filename, sizeBytes, downloadUrl, diffSummary?, beforeText?, afterText?, revealPath?}` | edit produced a downloadable file card |
| `status` | `step{stepId, title, detail?, toolName?, state, durationMs?}` | Thinking-drawer timeline row (running → done/error) |
| `thinking` | `agent?, delta` | reasoning stream for the Thinking drawer |
| `run:done` | `sessionId, outcome, noteFile?, error?` | turn end (outcome: completed/clarify/error) |

Global-bus extras: `agent:message` (persisted message), `chat:saved`,
`task:updated`, `note:created`, `download:*`, `engine:status`,
`provider:updated`, `connector:updated`, `approval:resolved`.

Message ordering: every feed item carries a unique `messageId`
(`crypto.randomUUID`) plus a monotonic `seq`; render order is by `seq`, never
clocks, so later events can never overwrite earlier bubbles.

## Orchestrator (`orchestrator/orchestrator.ts`)

- **Q&A** — single conversational turn, no task plumbing.
- **Agent** — one autonomous turn with the tool loop enabled.
- **Builder** — durable board-driven team studio (`builder/builderEngine.ts`
  over `builder/boardDb.ts`, a SQLite coordination plane at
  `~/.localcrew/board.db`). The Team Lead decomposes the prompt into a
  `mission` + `tasks` + shared `team_memory`; teammates claim cards with an
  atomic conditional `UPDATE` (never double-claimed) and stream
  `teammate_chunk` events. Code-enforced limits: delegation depth ≤ 2,
  fan-out ≤ 6 per parent, ≤ 12 lifetime tasks per mission, and a token
  budget (warn at 80 %, auto-pause at 100 %). Every card passes a
  verification gate — an optional `verifyCmd` (local brain only) plus a
  fresh read-only Reviewer verdict against `team_memory` constraints —
  before `done`; failures route the card to `needs_you` where the user can
  Retry / Approve / Override (`POST /api/builder/tasks/:id/override`).
  Missions survive restarts and resume via `POST /api/builder/missions/:id/resume`.
  Team presets live in `builder/presets.ts` (Dev Crew / Research Squad /
  Everyday Ops) with per-agent prompt overrides via `PUT /api/builder/agents/:id`.

`toolTurn` streams tokens live while withholding the last 7 chars so a
`<<tool:…>>` marker split across chunks never leaks. Detected markers run
through the registry, then the results are appended and the loop continues.

### Thinking & Actions drawer

- `thinking` deltas come from three sources: `<think>…</think>` /
  `<|channel>thought…<channel|>` blocks scanned incrementally out of the
  token stream, provider `onThink` callbacks (OpenRouter `reasoning` /
  `reasoning_content` deltas), and orchestrator narration (routing, tool
  call decisions `→ name(args)` / `← ok`, builder assignments).
- `status` steps are derived in `app.ts`'s run-stream writer: `run:status`
  labels (with an optional `tool` field for real tool calls) become
  running→done steps with measured `durationMs`; `subagent_*`,
  `approval_required`/`approval_resolved` and `file_ready` map onto the
  same timeline. "Used X" completion labels land as instant done steps.
- Both persist onto the assistant `SessionMessage` as `thinkingLog` +
  `actionSteps` so past turns are inspectable; the web drawer auto-opens
  on the first event unless the user dismissed it for that turn
  (localStorage `localcrew-thinking-panel`), and the "See what I'm
  thinking" pill re-opens it.

## Tool Registry (`tools/registry.ts`)

Every tool — built-in or MCP — is a `ToolSpec`:

```ts
{ name, description, parametersSchema,
  requiresLocalBrain,   // true ⇒ invisible & refused on a cloud brain
  requiresApproval,     // true ⇒ approval card unless auto-approve
  enabled?,             // live connector gate
  describeCall(args),   // one-line card/pill summary
  run(call) }           // never throws — {ok,result} | {ok:false,error}
```

- `registry.available(ctx)` — what the model may see this turn.
- `registry.execute(call, ctx)` — gate → approval → dispatch.
- Approval-gated today: `edit_word_doc`, `send_file_to_telegram`.
  `connectors.localMac.autoApprove` skips the cards.
- MCP servers register `mcp_<id>_<tool>` specs at connect time;
  `unregisterByPrefix` removes a whole server on disable/delete.

### Approvals

`requiresApproval` + no `autoApprove` ⇒ `registry.execute` suspends on
`ctx.requestApproval(req)`. app.ts resolves it via
`POST /api/approvals/:id {approved}`; the card is emitted as
`approval_required` on the run stream and `approval:resolved` on the global bus.
Deny returns `{ok:false, error:"Action denied…"}` to the model, which narrates
the cancellation. Headless paths (Telegram) attach no approver ⇒ gated tools
fail closed.

## Connectors (`connectors/`)

| connector | tools | brain lock |
|---|---|---|
| Local Mac (`localMac.ts`) | file search/list/read, `read_word_doc`, `edit_word_doc` (+backup +preview), `get_system_ram_and_top_apps`, `send_file_to_telegram` | local GGUF only |
| Web Browser (`webBrowser.ts`) | `scrape_webpage` (SSRF-blocked, readability→markdown, Chrome fallback), `scrape_multiple_urls` | any |
| MCP (`mcp.ts`) | `tools/list` → `mcp_<id>_*` dynamic specs over stdio JSON-RPC or streamable-HTTP | per-server `localOnly` (default ON for stdio) |
| Telegram (`telegram.ts`) | inbound prompts via `runConnectorTurn` | reuses registry ctx |

`edit_word_doc` writes a timestamped copy to `workspace/backups/` before
mutating and returns a `preview{kind:"docx-diff", beforeText, afterText,
backupPath}` for the Workbench; `POST /api/docx/restore` copies a backup back.
It also copies the result to `workspace/outputs/edited-<name>` and emits a
`file_ready` card with `revealPath` set to the in-place target, so the chat
renders Download Copy / Reveal in Finder / View Diff.
`POST /api/system/open` shells out to the OS file handler;
`POST /api/system/reveal-file` runs `open -R` on an allowlisted path.

## Second Brain — Local Semantic Search (`rag/localIndex.ts`)

`LocalBrainIndex` maintains `~/.localcrew/index/brain.db` via `node:sqlite`
(Node ≥22 built-in — zero native deps):

- `files(path PK, mtimeMs, sizeBytes, indexedAt, chunkCount)` — incremental
  skip: unchanged files are stat-compared and never re-extracted.
- `chunks_fts` — FTS5 virtual table (`filePath, chunkIndex, content`,
  `porter unicode61`) for BM25 keyword retrieval.
- `chunk_embeddings(chunkKey PK, vector BLOB)` — Float32 vectors, L2-normalized
  at write time so dot-product = cosine similarity.

Indexing walks only `connectors.localMac.allowedPaths`, matching
`.md/.txt/.csv/.json/.pdf/.docx` (pdf via `pdf-parse`, docx via `mammoth`),
chunking at ~400 tokens with 50-token overlap, skipping binaries/NUL bytes,
`node_modules`, `.git`, and files >20 MB. `GET /api/rag/status` reports
counts/last-indexed/progress; `POST /api/rag/reindex` rescans (async).
`connectors.localMac.secondBrain: false` disables the feature.

Retrieval is hybrid: BM25 leg + optional vector leg fused with Reciprocal
Rank Fusion (k=60), capped at topK=5 hits within ~2,000 tokens total so
`n_ctx` never overflows. Embeddings come from a dedicated embedding GGUF
auto-detected in `~/.localcrew/models/` (e.g. nomic-embed-text); when absent
or the chat model exposes no embedding context, the indexer degrades to
FTS5-only (`embedder: "fts-only"`) without errors.

The `semantic_search_files({query, folder?, topK?})` tool spec is
`requiresLocalBrain: true` — invisible and refused on cloud brains — and its
`folder` arg is validated against `allowedPaths` before hitting the index.
Live `event: status` steps ("Searching Second Brain…") surface in the
Thinking drawer.

## Skills Library (`skills.ts` + `skills/*.md`)

Dual-directory loader: repo-root `skills/*.md` (built-ins) +
`~/.localcrew/skills/*.md` (user skills override built-ins by `id`). Each file
is YAML frontmatter (`id, title, description, icon, mode, requiresLocalBrain,
inputs[]`) + a Markdown prompt body with `{{var}}` interpolation.

- `GET /api/skills` — all skills; `locked: true` when
  `requiresLocalBrain && provider !== "local"`.
- `POST /api/skills` — writes a custom skill to `~/.localcrew/skills/<id>.md`.
- `DELETE /api/skills/:id` — removes user skills only (built-ins return 403).

Web: empty-chat skills grid + `⚡ Skills` picker; skills with `inputs` open an
inline form, then switch the composer `mode` and stream execution.
`+ Create Skill` saves recurring workflows as new `.md` files.

## Remote Mobile MCP Bridge (`mcpServer.ts` + `links.ts` + `connectors/devinBridge.ts`)

- `POST /mcp` — Streamable-HTTP MCP server (JSON-RPC: `initialize`,
  `tools/list`, `tools/call`, `ping`), Bearer-authed with
  `connectors.mobileBridge.apiToken` (`lc_mcp_<rand>`, auto-minted +
  persisted in config.json). `GET /mcp/sse` serves the legacy SSE transport
  (`endpoint` event → `/mcp?token=…` for header-less clients).
- Tools: `ask_local_crew` (qa/agent turns via `runConnectorTurn`; builder
  runs the full pipeline and converts `file_ready` cards into signed
  links), `get_desktop_file` (Local-Mac search → local-model summary →
  signed link, optional Telegram mirror), `list_workspace_notes`,
  `send_to_local_devin`.
- `GET /dl/:token/:filename` — stateless HMAC-SHA256 tokens
  (`base64url{path,expiry}.sig`, TTL from `linkTtlSec`, default 15 min):
  sig-checked, expiry-checked, filename-matched, and re-checked against the
  Local Mac allowlist at serve time. Inline for pdf/img/txt/md, attachment
  otherwise.
- `send_to_local_devin` (also a registry spec, `requiresLocalBrain`, gated
  by `localMac.devinHandoff`) drives Devin via osascript: POSIX-file
  clipboard → activate Devin app or a "Devin"-titled Chrome/Arc/Safari tab →
  ⌘V → prompt → Return; surfaces the Accessibility-permission fix.
- `TunnelManager` gives the phone a public URL: `publicUrl` (Tailscale
  Funnel / named tunnel) > `tunnelToken` (`cloudflared tunnel run`) >
  `useTunnel` (trycloudflare quick tunnel, URL scraped from stderr).
- Privacy lock: `get_desktop_file` + `send_to_local_devin` return
  `isError` while a cloud brain is active; `/mcp` + `/dl` 404 while the
  bridge toggle is off.

## Attachments (`attachments.ts`)

- `POST /api/chat/upload` (multipart, `.pdf/.docx/.txt/.md`, 25 MB cap) saves
  the original to `workspace/uploads/<id>-<name>`, extracts text
  (`pdf-parse`/`mammoth`/utf8) into a `.txt` sidecar, and records an
  `index.json` entry — both survive restarts via `AttachmentStore.rescan()`.
- Upload ids ride on `POST /api/chat/stream {attachmentIds}` →
  `bindSession` links them to the chat; `forSession` gates
  `read_attached_document` / `edit_attached_document` (available on **any**
  brain — the user explicitly uploaded the file into chat).
- `edit_attached_document` writes a NEW file to `workspace/outputs/
  edited-<name>` (originals never mutated): `.docx` is a surgical
  `word/document.xml` edit (run-level replace → whole-paragraph fallback,
  appends inserted before `<w:sectPr>`), `.pdf` is a clean pdf-lib rebuild
  from the edited text, `.txt/.md` a plain rewrite. Emits `file_ready` +
  a `preview` diff.
- `GET /api/files/download/:fileId` serves `workspace/outputs/` with
  `Content-Disposition: attachment`.
- Frontend: paperclip + drag-drop in `Workspace.tsx`, removable chips,
  attachment chips in the user bubble, a download card + "View Diff"
  (opens the Workbench diff tab) under the assistant reply in `ChatFeed.tsx`.

## Privacy invariants

1. `requiresLocalBrain` tools are stripped from `describeForPrompt` **and**
   refused in `execute` while `providers.activeId() !== "local"` or no local
   model is loaded — defense in depth.
2. Local Mac paths are confined to `connectors.localMac.allowedPaths`
   (symlink-resolved, traversal-rejected).
3. `scrape_webpage` refuses loopback/RFC1918/link-local/`.local` hosts.
4. `localOnly` MCP servers suspend on cloud brains exactly like Local Mac.
5. `/api/docx/restore` only accepts sources inside `workspace/backups/`.

## Context management

`context.ts` estimates tokens (chars ÷ 4), folds old turns into a cached
rolling summary via `prepareContext`, and `runChat` hard-trims to
`contextSize × compactAt%` before llama.cpp — so context-shift compression
never fires. `POST /api/context/compact` triggers `compactNow` on demand.

## Config (`~/.localcrew/config.json`)

```jsonc
{
  "provider": "local" | "openrouter",
  "openrouter": { "apiKey", "service", "model", "models", "customModels" },
  "modelSettings": { "<modelId>": { "contextSize", "maxTokens", "temperature", "compactAt" } },
  "customModels": [{ "id", "label", "path", "sizeBytes", "source": "custom" }],
  "mcpServers": [{ "id", "name", "transport": "stdio|http", "command"?, "args"?,
                   "env"?, "url"?, "enabled", "localOnly" }],
  "connectors": {
    "telegram":  { "enabled", "botToken", "allowedChatId", "sessions" },
    "localMac":  { "enabled", "allowedPaths", "autoApprove" },
    "webBrowser": { "enabled", "engine": "auto|headless" }
  }
}
```

## Models

`models.config.ts` holds the curated presets (Gemma 3 4B, Gemma 4 E4B /
12B / 26B-A4B MoE / 31B); `models.ts` maps RAM tiers to a recommended +
allowed set (`<8 GB`→4B, `8–15`→E4B, `16–23`→12B, `≥24`→26B-A4B). `modelStatus()` additionally
scans `MODELS_DIR` recursively plus top-level `~/Downloads/*.gguf` for
dropped files (`local-<hash>` ids)
and merges `customModels` (external paths registered via
`POST /api/models/local/register`, deletable via `DELETE /api/models/local/:id`
without touching the source file). `resolveModelPath()` lets
`/api/models/switch` load presets, discovered and registered files uniformly.

## Tests

`packages/server` runs `vitest run`: registry gating/approvals, MCP client
(stdio + http), docx backup/edit integrity, context compaction < 80% budget,
mode routing (qa/agent/builder), streaming invariants, SSRF, workspace,
models, config.
