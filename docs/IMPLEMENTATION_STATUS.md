# Implementation status

_Last updated: end of Milestone 2 (2026-11-27). Update this file at the end of every milestone._

Legend: ✅ verified by execution · 🟡 implemented, not verified live · ⬜ not started

## Milestones

| #   | Milestone                                                    | State                            |
| --- | ------------------------------------------------------------ | -------------------------------- |
| 1   | Infrastructure and agent foundation                          | **Done**                         |
| 2   | Persistence and background execution                         | **Done**, gaps listed below      |
| 3   | **WhatsApp** channel (replaces Telegram) + initial dashboard | ⬜ after 4 and 6                 |
| 4   | Gmail, Calendar, LMS integrations                            | 🚧 **in progress** (see below)   |
| 5   | Claude coding subsystem + sandboxing                         | ⬜                               |
| 6   | Autonomous workflows / scheduling                            | 🚧 **in progress** (schema only) |
| 7   | Dashboard completion                                         | ⬜                               |
| 8   | Hardening, recovery testing, final verification              | ⬜                               |

## Reliability and hallucination mitigation (added; details in [RELIABILITY.md](./RELIABILITY.md))

Built into the agent loop (`packages/agent-core`), so it applies to every run in the worker:

- Structured answers via `submit_answer` (facts with evidence ids, assumptions, suggestions, unknown) rendered by code.
- Evidence ledger (id, tool, call id, UTC retrieval time, stale flag) rebuilt from persisted messages, so it survives approval pauses.
- Deterministic checks: schema validation of tool arguments and outputs; every figure, name, address and ID in a fact
  must appear in its cited evidence; no claims about email/academic/calendar/coding data without a related successful
  tool call; no "I sent it" without a verified action; tool failures always appended to the answer by code.
- Independent action verification (`verify` policy + verifier tools) for send-mail, create-event and the demo note.
- 20B -> 120B escalation on complexity and on repeated failure, persisted on the run.
- New deterministic tools: `util_calculate` (exact arithmetic, no eval) and `util_date_math` (DST-correct), shared via `packages/toolkit`.
- `packages/evals`: 60 tasks (11 adversarial), simulated user world with fault injection, code-based scoring, 5 configurations,
  report as JSON + Markdown, `pnpm eval`.

Verified by execution: the oracle scores 100% on all 60 tasks through the full harness (CI); a hallucinating scripted
model reaches the user 100% of the time without the harness and 0% with it; unauthorized-action tests; schema,
grounding, verification, escalation and failure-disclosure unit and loop tests.

**Not verified: how GPT-OSS-20B and 120B actually score.** No live evaluation has been run (no key was available to me).
Run `pnpm eval` with your Groq key; the first results are the real baseline. Expect to tune the heuristics from them
(false rejections of correct answers cost extra model calls). Also unverified: that these models follow the
`submit_answer` protocol reliably (a failure shows up as repairs and escalations in the report).

Two contract rules this introduced for Milestone 4's tools: declare an `outputSchema`, and return every instant in UTC
**and** local time.

## In progress: Milestones 4 and 6 (committed mid-way; nothing here is wired into the running services yet)

**Plan change:** the chat channel is now **WhatsApp**, not Telegram, and Milestones 4 and 6 come first.
`Notification` rows plus a `NotificationChannel` interface exist so WhatsApp becomes one adapter later.

Built and tested (47 tests, `packages/integrations`):

- AES-256-GCM credential sealing with key versions and per-row AAD (`crypto.ts`), SSRF-safe HTTP client with
  host allowlist, connect-time private-address blocking, redirect re-checks and size limits (`net-guard.ts`),
  DST-correct time-zone and free-slot maths (`time.ts`).
- Gmail: message/header/body parsing (HTML stripped, invisible characters removed), deterministic
  classification (user rules, academic domains, promotional, action-required), RFC 5322 draft composition with
  header-injection checks and a **content hash** that will bind an approval to the exact draft that gets sent.
- Notification service (dedupe key per fact, quiet hours defer instead of drop) and dispatcher (no channel yet).
- Account/credential service (encrypted tokens, `NEEDS_REAUTH` + one notification per failure) and Google OAuth
  with PKCE, single-use `state`, minimum scopes per feature, token refresh and revoke (**written, not yet tested**:
  needs a fake token API; it compiles but has had no tests).
- Schema + migration for accounts, credentials, OAuth state, sync state, email records, importance rules, calendar
  refs, academic courses/records/changes, notifications, settings, automations; tool policies for ~30 new
  Gmail/Calendar/LMS/automation tools (declared in the manifest, so they are invisible until implemented).

**Not built yet:** Gmail/Calendar API clients and services, sync, MCP tools, LMS adapters (Moodle API and the
Playwright path), the scheduler, workflows (sync jobs, briefings, reminders), automation proposal/confirmation,
and the API endpoints for connecting accounts. No Google or LMS credentials have been used.

## Milestone 1 (foundation), summary

Monorepo (pnpm 12, TS 6.0.3 strict, ESM, `tsc -b`), own agent loop, Groq provider, own MCP server/client on
MCP SDK v2, permission engine with HMAC action-bound approvals, NestJS API, Postgres + pgvector, Redis,
nginx ingress with drop-in `sites/`, hardened containers. Verified in the M1 report; still green.

## Milestone 2: what exists

| Capability                                                                                                                                                            | State                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Schema + migration: tasks, attempts, dependencies, events, outbox, consumed nonces, run message log, model usage, conversations, messages, memories (`vector` column) | ✅ applied to real Postgres; schema/DB drift check clean                                                    |
| Task state machine, validated transitions, every change a guarded `UPDATE … WHERE status IN (…)`                                                                      | ✅ pure + DB tests                                                                                          |
| Transactional outbox → BullMQ (jobId = outbox id), `SKIP LOCKED`, backoff, add-timeout so a dead Redis cannot wedge it                                                | ✅ real Redis and simulated-down tests                                                                      |
| `TaskRunner`: atomic claim, attempts, heartbeats, per-handler timeout, cancellation through `AbortSignal`, lost-lease protection, bounded retry backoff               | ✅ 23 DB tests                                                                                              |
| Dependencies (release on success, transitive cancel on failure) and priorities                                                                                        | ✅ DB tests + real BullMQ priority order                                                                    |
| `Reaper`: stale `RUNNING` → requeue / reconcile / fail; lost `QUEUED` → republish; durable-nonce purge                                                                | ✅ DB tests + **real `kill -9`** (below)                                                                    |
| Run journal: side-effecting call committed **before** execution; never re-executed after a crash                                                                      | ✅ crash-state tests (caveat 1)                                                                             |
| `RECONCILIATION_REQUIRED` + `POST /v1/tasks/:id/reconcile`: human states whether it happened; the model continues with a definite fact                                | ✅                                                                                                          |
| Approvals: persisted with exact args, single atomic decision, expiry + sweeper, multi-approval runs, grant consumed in DB **and** MCP server                          | ✅                                                                                                          |
| Durable Postgres nonce store in the MCP server (closes the M1 gap: replay refused after restart)                                                                      | ✅                                                                                                          |
| Run state persisted (`RunMessage`); resume from any point; limits/spend carried across pauses and retries                                                             | ✅                                                                                                          |
| Conversation memory: budgeted context, rolling summary by the fast model, concurrent-append-safe sequencing                                                           | ✅                                                                                                          |
| Structured memory: provenance, `PROPOSED` vs `CONFIRMED`, proposals can't overwrite confirmed keys, credential-looking text refused, bounded growth, retention purge  | ✅                                                                                                          |
| pgvector semantic search behind a configurable, opt-in embedding provider                                                                                             | ✅ real pgvector with a **test-only** bag-of-words embedder · 🟡 never run against a real embedding service |
| MCP tools `memory_search` (read) and `memory_propose` (new `internal_write` risk level)                                                                               | ✅ through the real agent path                                                                              |
| API: `POST /v1/runs` (202), runs / tasks / events / cancel / reconcile, approvals, memories CRUD + confirm, conversations; owner isolation; grants never returned     | ✅ 8 HTTP tests + live container run                                                                        |
| `agent-worker` process: Groq with startup model validation (+ optional tool-call probe), drain on SIGTERM, health endpoint, egress-only network                       | ✅ in containers against a **fake** Groq (below) · 🟡 not against real Groq                                 |
| `pnpm check:deps`: fails when a package imports something it does not declare                                                                                         | ✅ (found a real bug, below)                                                                                |

### Test totals at end of M2

**141 tests pass, 0 fail, 0 skipped** in 14 files, with Postgres and Redis available (`eval "$(./infrastructure/deployment/test-db.sh)"`). `tsc -b`, ESLint, Prettier, `prisma validate` and `check:deps` are clean. Without
`TEST_DATABASE_URL` the DB suites are reported as skipped, never as passed.

### Container verification (real images, real Compose, fake LLM)

The images were built from scratch in an isolated Docker build and the full stack was started (postgres, redis,
migrate, mcp-server, api, agent-worker; all healthy). Groq was replaced by `tests/e2e/fake-groq.mjs`, an HTTP
server speaking the Groq API shape (clearly a fake; the real `groq-sdk` parses its responses).

- **Build caught a real bug:** `apps/api` imported `zod` without declaring it (hidden locally by hoisting;
  the clean build failed with TS2307). Fixed, and `pnpm check:deps` now guards it.
- **Approval flow through the API:** `POST /v1/runs` → 202; run paused in `WAITING_APPROVAL` showing the exact
  args; approve → 201; a second approve → 409; run resumed and finished `SUCCEEDED` (2 iterations, 1 tool call).
  Timeline: `created > status.running > agent.llm > agent.tool.requested > agent.tool.approval_required >
status.waiting_approval > approval.approved > status.queued > status.running > … > status.succeeded`.
- **Read-only run** completed with no approval; the model-proposed memory was stored `PROPOSED / LLM_INFERRED`.
- **Real `kill -9` of the worker container mid-run:** exit 137, task left `RUNNING` with attempt #1 open.
  After restarting the container the reaper marked #1 `stale` (≈55 s after the last heartbeat), requeued, a new
  worker ran attempt #2, and the task ended `SUCCEEDED`.
- **Graceful stop:** SIGTERM → "draining" → exit 0 in 1 s (no task was in flight at that moment).

## Not verified / known gaps (read before building on this)

1. **Crash tests for side effects reproduce the post-crash DB state; they do not kill a process at that exact
   instant.** The live `kill -9` drill hit a read-only phase (waiting on the LLM). Killing precisely between
   "journal committed" and "tool returned" needs a fault-injection hook; planned for M8.
2. **No live Groq call has been made.** `validateModels()` / `probeToolCalling()` have only run against the fake.
   Do one real run before trusting model/pricing config.
3. **Embeddings**: only a test embedder was used. No ANN index (column is dimension-agnostic); fine at
   personal scale, add HNSW once you fix a model and dimension.
4. Unconfirmed → confirmed memory review exists only as API endpoints (UI in M3/M7).
5. No SSE/WebSocket yet: `GET /v1/tasks/:id/events?after=` is pollable. No notifications are sent when a task
   needs approval, fails, or needs reconciliation (Telegram, M3). Until then you must poll `/v1/approvals`.
6. `maxDelegationDepth` is defined but unenforced (no delegation tools until M5). Tool selection offers every
   manifest tool (fine at 5 tools).
7. Per-day / per-month **budget enforcement across runs** is not built; per-run limits are. `ModelUsage` rows
   are recorded for M6/M7. Concurrent expensive jobs have no budget reservation yet (M5/M6).
8. The reaper closes a stale `TaskAttempt` before its guarded transition; if it loses that race the attempt
   row is labelled `stale` although the other worker finished it (cosmetic).
9. Drain-under-load on shutdown is untested (graceful stop was only tried with an idle worker).
10. Backup/restore and Let's Encrypt scripts are still never executed.
11. The workspace is not a git repository.

## Decisions taken without asking (change if you disagree)

- New risk level `internal_write` (auto-allowed; only Alfred's own reversible state) so memory proposals need
  no approval. The brief asked for "at least three" levels.
- Model-proposed memories are always `PROPOSED` and never reach the system prompt until you confirm them.
- Retries are owned by Postgres (BullMQ `attempts: 1`) so a retry decision can depend on side-effect safety.
- Approval TTL 24 h, grant TTL 15 min, both env-configurable.
- Groq variables are optional at the Compose level so `docker compose` works before Groq is configured; the
  worker itself refuses to start without them and names what is missing.
- The test database is a separate `alfred_test`; the helper refuses any other name because it TRUNCATEs.
- `agent-worker` is the only application container on a network with internet access.

## Next: Milestone 3 plan

1. `telegram-bot` (grammY): owner allowlist by numeric user id; `/start /help /briefing /tasks /approvals
/status /cancel /memory /costs`; inline approve/reject buttons that call `ApprovalService.decide`
   (already replay-safe); idempotency key = Telegram update id.
2. Notification table + delivery with quiet hours; notify on approval needed, completion, failure,
   `RECONCILIATION_REQUIRED`.
3. SSE for task events; dashboard (React + Vite + Tailwind): Overview, Agent chat, Task center, Approvals first.
4. Daily/monthly budget accounting from `ModelUsage`.
