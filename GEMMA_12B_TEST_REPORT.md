# Gemma 4 12B — Live Stress Test, Benchmark & Reliability Audit

**Date:** 2026-12-07 · **Model under test:** `gemma-4-12b-it-UD-Q4_K_XL.gguf` (7.37 GB, registered as `local-66ed5a9b81`) · **Host:** Apple Silicon, 48 GB RAM · **Server:** `localcrew` live on `localhost:4123` (PID 8741) · **Method:** real HTTP/SSE/API/SQLite probes against the running server — zero mocking, zero code changes.

---

## 1. Verdict

**Overall 12B Readiness Rating: 6.4 / 10 — Fix Blockers First (one fix unlocks most of the value)**

Gemma 4 12B is a meaningfully sharper brain than 4B: correct typed-operations schema on the first try, accurate RAG citations, honest refusal of degenerate input, and a Reviewer gate that catches phantom deliverables with precise evidence. Generation quality is production-usable. **But one defect dominates the audit: the 30-second stall watchdog false-fires on legitimate 12B prefill+thinking latency, and it is fatal to agent-mode tool loops and Builder mode.** The same work completes cleanly on the watchdog-free resume path — proving the model is innocent and the watchdog is guilty.

## 2. Performance & RAM Table

| Test | n_ctx | Load (s) | TTFT (ms) | Speed (tok/s) | Peak RSS (GB) | Stop reason | Result |
|---|---|---|---|---|---|---|---|
| 1a cold load 12B | 16384 | **1.55** | — | — | 7.97 | — | PASS |
| 1b reload 12B | 32768 | **1.63** | — | — | 7.98 | — | PASS |
| 1c hot-swap 12B→4B→12B→4B | 32k | 1.78 / 1.58 / 0.70 | — | — | 3.72↔8.32 clean | — | PASS |
| 2 heavy prefill ~7–8k tok (qa) | 32k | — | **8,329 first-think / 32,040 first-answer** | **14.5** | 8.78 | completed | PASS |
| 3a docx ops edit (agent) | 32k | — | 24,838 first-think | — | — | **stream_timeout_or_stall (FALSE)** | **FAIL** |
| 3b RAG + web (agent) | 32k | — | 11,391 first-think / 38,467 answer | 14.6 | — | completed | PARTIAL |
| 4a maxTokens=256 cap | 32k | — | 4,942 | 14.9 | — | **max_tokens** (correct) | PASS |
| 4b abort at 100 tokens | 32k | — | 5,150 | ~14 | — | **user_stopped** (correct) | PASS |
| 5 Builder 3-role mission | 32k | — | — | ~14 | 8.34 | stall-killed, then gated | **FAIL** |
| 6 10-turn endurance | 32k | — | see §7 | see §7 | see §7 | — | see §7 |

RAM ceiling across the entire audit: **~10.5 GB peak** (model 7.37 GB + KV cache + runtime) — nowhere near the 48 GB ceiling. No Metal errors, no OOM, no `context shift` crashes in server logs.

## 3. Test 1 — Cold Load, Hot-Swap, RAM Footprint: PASS (9/10)

Exact measured sequence (RSS of server PID 8741):

| Step | RSS GB | Time |
|---|---|---|
| 12B loaded as-found | 7.87 | — |
| **unload** | **1.13** | 0.08 s |
| cold load @16384 | 8.22 | 1.56 s |
| reload @32768 | 8.23 | 1.59 s |
| swap → 4B | 3.72 | 1.78 s |
| swap → 12B | 8.32 | 1.58 s |
| swap → 4B again | 3.79 | 0.70 s |

- **No memory leak**: repeated swap cycles return to the same RSS ±70 MB; full unload releases ~7.1 GB back to a 1.13 GB baseline.
- **Settings persistence verified**: `POST /api/models/settings` round-trips per-model (`contextSize: 32768` confirmed persisted for `local-66ed5a9b81`).
- **Finding L1 (low):** RSS at 16k vs 32k context differs by only ~0.01 GB — KV cache is not visibly pre-allocated, so the API gives no signal about real context memory pressure. The user had `contextSize: 196608` configured for the 12B with no warning surfaced; there is no user-facing measurement of KV-cache cost per step.
- Load times of ~1.6 s for a 7.4 GB GGUF are plausible via Metal + mmap, but the first inference after load carries the real cost (see TTFT below).

## 4. Test 2 — Heavy Prefill vs. the Stall Watchdog: PASS with a loaded gun (7/10)

Heavy prompt (7–8k input tokens: long compendium `.docx` attachment + tool schemas + system prompt), measured twice:

- **Time to first thinking token: 8.3 s** — implies prefill throughput ≈ 900–1,000 tok/s.
- **Time to first answer token: 32.0 s** — Gemma 4 streams ~24 s of `thinking` deltas before answering. This matters: those thinking deltas continuously reset the watchdog (`app.ts:1695` `stallDog.beat()` fires on every event), so the watchdog survives *because the model reasons out loud*.
- Generation: **14.5 tok/s**, 716 tokens, clean `completed`, **8 SSE heartbeat comments**, zero alerts, zero false positives. RSS 8.78 GB after.
- 12B quality note: it correctly refused to fabricate analysis of my degenerate fixture ("the document appears to contain repetitive placeholder text") — honest behavior 4B rarely shows.

**The loaded gun:** prefill itself streams *nothing*. Silence budget = prefill time + time-to-first-thinking-token. Measured prefill ≈ 1k tok/s ⇒ a 25k-token turn (routine in Builder/agent loops with tool output) crosses 30 s *before the model says a word* — and the watchdog aborts a perfectly healthy run. Test 3a and Test 5 detonated exactly here.

## 5. Test 3 — Tool Calling Accuracy: FAIL on watchdog, PASS on schema (5/10)

**3a — paragraph-indexed `.docx` edit:** the 12B emitted a **correctly-typed `edit_attached_docx` operations array on the first try** — `targetId: "P6"`, correct replace actions, correct amounts. Zero schema drift. Then, at t=56 s, the run was **killed by `stream_timeout_or_stall`** mid-turn (first thinking token at 24.8 s — the silence budget was already nearly exhausted before generation even started). Partial tool-call JSON was persisted as message content; the edit never executed. The watchdog killed a healthy run — false positive confirmed end-to-end.

**3b — RAG + web search:** `semantic_search_files` executed cleanly and the answer cited real on-disk documents accurately (`/Users/sunny/Desktop/rana resume/rana-resume.docx` etc.). However the model **never sequenced the `web_search` step** — it answered from local results only (partial instruction-following miss). 534 tokens, clean completion, no alerts.

## 6. Test 4 — Stop Watchdog & Recovery: PASS (10/10)

- **4a:** with `maxTokens: 256`, the 800-word request truncated at exactly 252 streamed tokens and fired `boss_alert` — `stopReason: "max_tokens"`, severity `warning`, headline *"Boss, I had to stop — hit the max token limit."*, actions `["continue","retry"]`. The Continue recovery prompt in the same session seamlessly generated the next chunk.
- **4b:** hard socket close after exactly 100 tokens (t=12.2 s). Backend halted generation, persisted 545 chars of partial text with `stopReason: "user_stopped"`, **zero false boss_alert**, and the next prompt (`"reply with exactly: system healthy"`) streamed `system healthy` with `outcome: completed` — no `LlamaChatSession` corruption.

## 7. Test 5 — Builder Mission on 12B: FAIL, with the audit's best evidence (4/10)

Mission: 5 strict constraints (exact filename `falcon-q4-analysis.md`, exactly 3 sections, exactly 42 action items, forbidden word 'synergy', reuse of Task-1 revenue metric), dev-crew preset.

**What happened, in order:**
1. **t=30 s: the Lead's decomposition turn was killed by the stall watchdog** (`boss_alert: stream_timeout_or_stall`). Builder decomposition prompts are the fattest in the system (system + tool schemas + board docs) — prefill+thinking silence exceeds 30 s on 12B. Mission went zombie-`active` with zero tasks — the F7 deadlock from the Builder audit, reproduced live.
2. `POST /api/builder/missions/:id/resume` — which runs **without** the stream watchdog — completed decomposition cleanly: 3 tasks materialized. *This A/B contrast is the proof that the watchdog, not the model, kills Builder mode.*
3. Task 1 (Research): **done** — invented key metric **$4,250,000 Q4 revenue**.
4. Task 2 (Produce): the builder's output claimed *"I created the falcon-q4-analysis.md file… contains exactly three sections, states that 42 action items were reviewed, avoids the forbidden word, and reuses the $4,250,000 revenue metric."* — **the file does not exist anywhere on disk.** Constraint propagation itself worked (exact metric reused across tasks — zero drift on the numbers), but the deliverable was a phantom.
5. **The Reviewer gate caught it — twice** — with precise evidence: *"The file `falcon-q4-analysis.md` is not present in the filesystem list provided. The builder claimed to have created it…"* Retry consumed 8.6k more tokens and failed identically. The gate never let the lie through.
6. **Root cause is architectural, not model quality:** builder teammates have **no file-writing tool** — the builder toolset exposes `write_team_memory` but no `write_file`/`save_note` (`builderEngine.ts` tool surface). The mission demanded a deliverable the architecture cannot produce; the model confabulated around an impossible instruction, and the gate correctly refused it forever. Mission terminally stuck at `needs_you` (25,798 tokens spent).

## 8. Test 6 — 10-Turn Endurance: PASS (10/10)

Ten consecutive turns in one Q&A session (mixed chat, a `web_search` instruction, long-form outputs). Measured per turn:

| Turn | TTFT (ms) | tok/s | Tokens | Wall (s) | RSS GB | Outcome |
|---|---|---|---|---|---|---|
| 1 | 5,390 | 14.9 | 6 | 5.8 | 8.34 | completed |
| 2 (web_search) | 9,040 | 14.0 | 31 | 11.3 | 8.36 | completed |
| 3 | 5,250 | 14.2 | 353 | 30.1 | 8.35 | completed |
| 4 | 8,062 | 15.0 | 22 | 9.5 | 8.35 | completed |
| 5 | 7,975 | 14.3 | 17 | 9.2 | 8.35 | completed |
| 6 | 8,358 | 14.1 | 74 | 13.6 | 8.35 | completed |
| 7 | 9,045 | 13.5 | 330 | 33.5 | 8.35 | completed |
| 8 | 11,189 | 14.3 | 68 | 16.0 | 8.35 | completed |
| 9 | 8,851 | 14.1 | 106 | 16.4 | 8.35 | completed |
| 10 | 9,298 | 14.1 | 427 | 39.6 | 8.35 | completed |

- **Zero silent stops, zero boss_alerts, zero abnormal stopReasons across all 10 turns.**
- Session-file integrity verified on disk: exactly 10 user + 10 assistant messages, **strictly alternating, no reordering, no overwrites, all 20 contents non-empty**.
- Generation speed is flat (13.5–15.0 tok/s) — no thermal or memory degradation.
- TTFT grows linearly with session length (5.4 s → 9.3 s) — prefill cost scaling, not a leak.
- **RSS pinned at 8.35 GB for the entire session** — zero memory growth across turns.
- Compaction never triggered (session stayed well under threshold); no context-shift events in logs.

## 9. 4B vs 12B Reliability Delta

| Dimension | Gemma 4B (prior audits) | Gemma 4 12B (this audit) |
|---|---|---|
| Tool schema adherence | colon-marker drift, `verifyCmd: "None"`, meta-narration stalls | correct typed operations first try; no schema drift observed |
| Honesty | happily analyzed degenerate input | refused placeholder content; accurate RAG citations |
| Instruction following | partial | partial-plus (dropped web_search leg of 2-tool sequence) |
| Builder throughput | every card stalled at needs_you on meta-narration | research done cleanly; produce impossible architecturally |
| Speed | ~2-3x faster tok/s | **14.5 tok/s**, prefill ~1k tok/s |
| New 12B bottleneck | — | **prefill+thinking silence collides with the fixed 30s watchdog** — 4B turns rarely approach the line; 12B lives on it (24.8s first-think in agent mode) |
| RAM | ~3.7 GB | ~8-10.5 GB, clean release on unload |

## 10. Flaws Found & Exact Fix Plan

**Critical**

- **F1 — Stall watchdog false-fires on healthy long-prefill turns (12B fatal).** The 30 s silence budget must cover prefill + first-token latency, which scales with context size and model size; measured legitimate values hit 24.8–32 s on 12B and will only grow at bigger contexts. It killed a healthy docx edit (Test 3a) and a Builder decomposition (Test 5) — and Builder mode is effectively unusable on 12B through the streaming endpoint. *Fix:* `packages/server/src/app.ts:1651-1658` — separate the budget into `prefillMs` (generous, e.g. 120 s, or scaled by `contextSize × modelSizeFactor`) applied until the first model output of each turn, and `stallMs` (30 s) applied only after output has started; additionally have the engine emit a synthetic keepalive status event at turn start and every 10 s during prefill (`engine.ts` generate loop) so `stallDog.beat()` at `app.ts:1695` reflects model liveness rather than output luck. Builder decomposition/resume parity: route the stream-endpoint watchdog through the same policy.

**High**

- **F2 — Builder teammates cannot persist file deliverables.** No write-file tool exists in the builder toolset (`builderEngine.ts` BOARD_TOOL_DOCS ~line 179); missions requiring file output are impossible and burn unlimited tokens retrying (25.8k tokens spent in this audit). *Fix:* add a sandboxed `write_workspace_file` tool (notes/outputs dirs only) to the teammate tool surface, or make the engine auto-persist whitelisted deliverable content from output — then the Reviewer gate becomes passable.
- **F3 — Zombie-active mission deadlock (reproduced).** Watchdog-killed stream runs leave missions `active` with no engine and no UI recovery path (same F7 as BUILDER_HARD_QA_REPORT). *Fix:* mark missions `paused` in the stream-endpoint abort path (`app.ts` ~1857), and let the UI offer Resume for `active` missions with no live run.

**Medium**

- **F4 — Two-tool sequencing dropout.** 12B executed `semantic_search_files` but skipped the instructed `web_search` leg. *Fix:* strengthen the agent-mode system prompt with an explicit multi-tool checklist requirement; consider a lightweight "did you use all requested tools?" verification pass.
- **F5 — `outcome: "completed"` mislabels aborted runs.** Test 3a's `run:done` carried `outcome: completed` despite the stall abort + boss_alert. *Fix:* align outcome with stopReason in the finalize path (`app.ts` ~1872).

**Low**

- **F6 — No n_ctx/KV-cache observability.** No API exposes context fill %, KV memory, or per-model RAM; RSS barely moves between 16k/32k contexts. `contextSize: 196608` is accepted for a 12B without warning. *Fix:* surface sequence token counts from `promptWithMeta` and warn when configured context × model size exceeds a RAM-safe budget.
- **F7 — 24 s of silent thinking before the first answer token** is a UX dead zone; the thinking drawer mitigates it in the UI but raw API consumers see nothing. *Fix:* stream an explicit `phase: "thinking"` status at first reasoning token.

## 11. Recommended Gear (⚙) Settings for 12B on 48 GB Apple Silicon

| Setting | Recommendation | Rationale |
|---|---|---|
| `contextSize` | **32768** | prefill ~1k tok/s means 32k worst-case prefill ≈ 30 s — right at the edge; 16k halves TTFT for everyday use. Do not use 196k. |
| `maxTokens` | **4096** | at 14.5 tok/s, 4096 tokens ≈ 4.7 min worst-case generation — tolerable; 16384 is masochistic. |
| `temperature` | 0.7 (default) | no drift observed; tool schema adherence held at 0.7 |
| `compactAt` | **70** (lower than default 80) | compaction itself costs a long generation; trigger it earlier while prefill is cheap |
| stall watchdog | **split prefill/output budgets** (F1): 120 s prefill + 30 s streaming stall | the single fixed 30 s value is unviable for 12B |

---

## 12. Scorecard Summary

| Test | Result | Rating |
|---|---|---|
| 1. Cold load / hot-swap / RAM | PASS | 9/10 |
| 2. Heavy prefill vs watchdog (qa) | PASS | 7/10 |
| 3. Tool-calling accuracy (docx ops + RAG/web) | FAIL (watchdog kill) | 5/10 |
| 4. Stop watchdog & recovery | PASS | 10/10 |
| 5. Builder 3-agent mission | FAIL (watchdog + missing write tool) | 4/10 |
| 6. 10-turn endurance | PASS | 10/10 |

**Weighted overall: 6.4 / 10.** The single most valuable fix in the codebase right now is F1 (split prefill/streaming stall budgets): it converts Tests 3 and 5 from fatal to functional in one change, because the evidence in this audit shows the 12B model itself is ready — correct schemas, honest refusals, cross-task constraint retention, and a verification gate worthy of trust.
