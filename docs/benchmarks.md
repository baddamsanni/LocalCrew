# Benchmarks & Release QA

This page summarizes the pre-release benchmark and hardening audits in a portable form. Machine-specific paths, personal files, and ephemeral test artifacts have been removed.

## v1.0.0 release verification

Final release verification was run against the exact npm tarball produced by `npm pack`:

- Build: passed for the React web UI, Fastify server, and CLI package.
- Automated tests: **252/252 passing** across 19 test files.
- Package smoke test: passed using a clean temporary home directory and `npx` against the packed tarball.
- Browser smoke test: React UI loaded with both static assets returning HTTP 200 and zero console errors, page errors, failed requests, or 404 responses.
- Hardware detection: Apple Silicon detection, 48 GB RAM reporting, Metal backend detection, and RAM-tier model recommendation all passed.
- Live local inference: a Gemma GGUF model loaded successfully and completed a live streaming chat turn.
- Builder board: a live mission progressed from board creation through execution and verification to `done`, with a Markdown report generated.
- Cloud privacy lockout: switching to a cloud brain disabled local-device access, locked the mobile bridge, and rejected attempts to re-enable local filesystem tools with a privacy error.

## Gemma 12B benchmark snapshot

Representative measurements from the Apple Silicon pre-release audit (48 GB RAM, Q4_K_XL GGUF, `node-llama-cpp`):

| Measurement | Observed result |
|---|---:|
| Cold load, 16k context | ~1.55 s |
| Reload, 32k context | ~1.63 s |
| Generation speed | ~14.5 tokens/s |
| Heavy prefill time-to-first-thinking-token | ~8.3 s |
| Peak resident memory during audit | ~10.5 GB |
| Hot model swapping | Passed |
| 10-turn endurance run | Passed |

Recommended starting settings for Gemma 12B on a 48 GB Apple Silicon machine:

| Setting | Recommendation |
|---|---:|
| Context size | 32768 |
| Max output tokens | 4096 |
| Temperature | 0.7 |
| Compaction threshold | 70% |

## Adversarial hardening coverage

Pre-release adversarial audits exercised the following areas with live HTTP/SSE calls, direct database inspection, browser automation, crash/restart scenarios, and real local models:

- Atomic task claiming and duplicate-work prevention.
- Delegation depth, fan-out, and lifetime task limits.
- Verification sabotage and phantom-deliverable detection.
- Mid-flight termination and cold restart recovery.
- Token-budget accounting and pause/resume behavior.
- Cloud-brain privacy isolation and local-tool lockout.
- Constraint retention across multi-agent Builder missions.
- Rapid stop/start behavior and UI stress.
- Path traversal, symlink escape, and document-restore boundary checks.
- Streaming stall detection, max-token classification, and user-stop recovery.

The launch test suite now covers these behaviors in automated form; historical audit transcripts are intentionally not published because they contained local machine paths and ephemeral user artifacts.
