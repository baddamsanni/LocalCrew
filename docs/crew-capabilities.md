# LocalCrew — Complete System Capabilities & Agent Crew Manifest

**LocalCrew** (`npx localcrew@latest`) is a zero-dependency, hardware-aware, privacy-first local AI orchestrator and cross-device workspace. It runs a local Node.js/TypeScript server and split-pane web workbench on your machine — powered by local GGUF models via `node-llama-cpp` (ships with **Gemma 4 E4B / 12B / 26B-A4B / 31B** and **Gemma 3 4B** presets, plus any user-supplied `.gguf`) with optional hybrid fallback to cloud models through **OpenRouter** (one API reaching OpenAI, Anthropic, Gemini and hundreds of other models).

---

## 1. Core Execution Modes & The 3-Agent Crew

Every prompt in LocalCrew runs through a unified orchestrator with real-time unbuffered SSE streaming (`status`, `thinking`, `agent:token`, `approval_required`, `file_ready`, `run:done`) and an instant **Stop (`■`)** interrupt signal:

1. **`Q&A` Mode (Fast Single-Turn & Tool-Assisted Answers)**
   - Optimized for low-latency answers, quick file lookups, document summaries, live web checks, and system RAM diagnostics.
   - Automatically routes file, system, and live-web intents to the active connectors before streaming the answer token-by-token.
2. **`Agent` Mode (Autonomous Multi-Step Tool Execution)**
   - Plans and executes multi-step workflows across approved local folders, document editors, web scrapers, and external MCP servers with human-in-the-loop approval gates for mutating or outbound actions.
3. **`Builder` Mode (Durable Board-Driven Team Studio)**
   - Dispatches complex tasks to a **persistent multi-agent team** coordinated through a SQLite board (`~/.localcrew/board.db`) — missions, tasks, shared team memory, and an audit log survive restarts and resume cleanly:
     - **Team Lead:** Decomposes the request into a mission plan, writes hard constraints into shared `team_memory`, and delegates concrete cards to specialists.
     - **Teammates (Researcher / Builder / Reviewer):** Claim cards atomically (no double-work), stream live progress, and write shared facts back to team memory for the whole squad.
     - **Verification Gate:** Every card must pass a fresh Reviewer check against the recorded constraints (plus an optional shell `verifyCmd` on local brain) before moving to Done — failures surface as **Needs You** cards with Retry / Approve / Override controls.
     - **Code-Enforced Guardrails:** Delegation depth ≤ 2, fan-out ≤ 6, ≤ 12 lifetime tasks per mission, and a configurable token budget that warns at 80 % and auto-pauses at 100 %.
   - The right split-pane becomes a **Live Team Board** with four tabs — **Board** (5-column Kanban: Needs You → Backlog → In Progress → Review → Done), **Thinking & Actions**, **Memory** (shared squad facts), and **Teammates** (role cards with editable prompts and 1-on-1 chat). Three team presets ship built-in: **Dev Crew**, **Research Squad**, and **Everyday Ops**.

---

## 2. Privacy-First "Local Brain Only" Security Architecture

LocalCrew enforces a strict hardware-and-privacy boundary between local models and cloud providers:

- **Local GGUF Mode Active (`node-llama-cpp`):** All local-privileged tools (`Local Mac` filesystem, in-place Word `.docx` editing, system RAM/process inspection, local stdio MCP servers, and local Devin handoff) are **unlocked and active**.
- **Cloud API Mode Active (OpenRouter):** All local-privileged tools are **automatically suspended and locked** so private desktop files, system telemetry, and local app controls are never exposed to external cloud endpoints.
- **Directory Allowlist Enforcement:** Even in local mode, file tools can only read, search, or edit inside explicitly approved folders (`~/Desktop`, `~/Documents`, `~/Downloads`, and `~/.localcrew/workspace`).
- **Human-in-the-Loop Approval Cards:** Mutating or outbound actions (overwriting a `.docx` file, sending a file via Telegram, or dispatching a task to local Devin) surface an interactive **Approve / Deny** card in chat (unless auto-approve is explicitly toggled on).

---

## 3. Connectors & Cross-Device Capabilities

### A. Local Mac Connector (Local Models Only)
- **File Discovery & Counting:** Lists, filters by date/size/type, and counts files across approved folders (`list_or_count_files`, `search_local_files`).
- **Document Reading & In-Place Word (`.docx`) Editing:**
  - Reads `.txt`, `.md`, `.csv`, `.json`, `.pdf`, and `.docx` files locally.
  - Edits `.docx` files in place via `jszip` XML manipulation (preserving original Word fonts, styles, headings, and tables), saves timestamped backups in `~/.localcrew/workspace/backups/`, and surfaces **Download Copy**, **Reveal in Finder**, and **View Diff** actions.
- **System RAM & Top Process Diagnostics:** Inspects real-time unified memory usage and top memory-consuming macOS apps (`get_system_ram_and_top_apps`) via safe read-only system queries.
- **Remote Local Devin Handoff (`send_to_local_devin`):** Stages an approved local file onto the macOS clipboard, focuses the running local **Devin** desktop app or browser tab via `osascript`, attaches the file, pastes the prompt, and hits Send — allowing remote task dispatch from mobile.
- **Second Brain — Local Semantic Search:** A zero-service SQLite FTS5 + optional local-embedding index (`~/.localcrew/index/brain.db`) over every approved folder. The `semantic_search_files` tool lets the crew find relevant passages inside `.md/.txt/.csv/.json/.pdf/.docx` files by meaning *and* keyword (hybrid BM25 + vector RRF), with incremental re-indexing, a live status row + **Re-index Now** button in the Local Mac connector card, and a hard privacy lock under Cloud brains. Toggle it in **Connectors → Local Mac → Second Brain**.

### B. Web Browser & Live Scraper Connector
- **Live Web Search (`web_search`):** Fetches current facts, dates, prices, and news snippets so local models never hallucinate outdated training-cutoff answers.
- **Token-Safe Page & Multi-URL Scraping (`scrape_webpage`, `scrape_multiple_urls`):** Renders static or JS-heavy web pages (via fast HTTP fetch or local Chrome/Playwright fallback), extracts clean main content with `@mozilla/readability`, converts HTML to compact Markdown via `turndown`, and caps output to prevent context overflow.

### C. Telegram Bridge (Mobile Chat & File Delivery)
- Connects via outbound long-polling (`@BotFather` bot token — zero open router ports required) so you can message your crew from your phone anywhere.
- Supports sending requested local files directly to your mobile Telegram chat (`sendDocument`) alongside local Gemma summaries.

### D. Remote Mobile MCP Bridge & Signed File Links
- **Standard MCP Endpoint (`/mcp`):** Exposes `ask_local_crew`, `get_desktop_file`, `list_workspace_notes`, and `send_to_local_devin` over Streamable HTTP / SSE protected by a generated Bearer token (`lc_mcp_...`).
- **Zero-Config Outbound Tunnel:** Connects via `cloudflared` quick tunnel, a Cloudflare Tunnel Token, or a user-provided Tailscale Funnel URL while your laptop is awake.
- **Expiring Signed Download Links (`/dl/:token/:filename`):** Mints short-lived (default 15-minute TTL, configurable), cryptographically signed HTTPS links so mobile AI clients (such as Gemini via MCP) can preview or download requested Desktop files directly on your phone.

### E. External MCP Client Hub
- Plugs into any third-party stdio or HTTP/SSE MCP server (Filesystem, Git, Apple Notes, Notion, Postgres, Puppeteer) via JSON configuration, with per-server **Local-Only Privacy Lock** toggles.

---

## 4. In-Chat Document Attachments, Live Workbench & Hardware Controls

- **In-Chat `.pdf` & `.docx` Upload & Download:** Attach PDFs or Word documents directly in the prompt bar (`📎` or drag-and-drop); the active model reads, edits, and returns a clickable **Download** card inside the chat bubble.
- **Collapsible "Thinking & Live Actions" Right Drawer:** Streams live tool execution steps, sub-agent handoffs, and model reasoning in an optional right split-pane — complete with a `✕` close button that collapses into a bottom **`See what I'm thinking`** pill.
- **Hardware-Aware Model & Context Controls:**
  - **Auto-Tiered Local Recommendations:** Automatically recommends the best-fit GGUF preset based on detected system RAM (`< 8 GB` → Gemma 3 4B, `8–15 GB` → Gemma 4 E4B, `16–23 GB` → Gemma 4 12B, `>= 24 GB` → Gemma 4 26B A4B MoE / 31B Dense).
  - **Custom `.gguf` Plug-and-Play:** Auto-discovers `.gguf` files in `~/.localcrew/models/` and `~/Downloads/` or lets you register any external `.gguf` path on disk.
  - **Model Gear (`⚙`) Sliders & Live Telemetry:** Adjust `contextSize` (`4K`–`264K`), `maxTokens` (up to `24K`), `temperature`, and auto-compaction thresholds (`80%` safety guard against `node-llama-cpp` context-shift crashes), paired with a live top-bar **RAM & Model Footprint** pill and a bottom **Cursor/Devin-style Context Meter**.
- **Persistent Local Workspace (`~/.localcrew/workspace/`):** Automatically saves all multi-turn chat histories (`chats/` — including per-turn `thinkingLog` + `actionSteps`), Builder/Agent action reports (`notes/`), file uploads/outputs, and document backups for instant search and reload across restarts.

---

## 5. 1-Click Shareable Markdown Skills Library

- **Dual-Directory Skills:** Built-in community skills ship in the repo `skills/*.md`; personal skills live in `~/.localcrew/skills/*.md` and override built-ins by `id` — contributors can add workflows via single-file Markdown PRs.
- **YAML Frontmatter + `{{var}}` Templates:** Each skill declares `id`, `title`, `description`, `icon`, `mode` (`Q&A` / `Agent` / `Builder`), `requiresLocalBrain`, and typed `inputs[]`; the Markdown body interpolates user inputs into a ready-to-run prompt.
- **1-Click Launch UX:** A skills card grid appears on the empty new-chat screen plus a compact **`⚡ Skills`** picker; skills with inputs open an inline form, auto-switch the composer mode, and stream execution. A **`+ Create Skill`** modal saves any recurring workflow as a reusable `.md` file.
- **Privacy-Aware Locking:** Skills flagged `requiresLocalBrain` show `locked` and refuse to run while a Cloud brain is active.
- **Built-In Starter Skills:** `tailor-resume`, `pdf-red-flag-checker`, `tidy-downloads`, `deep-research-dossier`, `daily-briefing`.
