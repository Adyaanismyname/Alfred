# Implementation status

_Last updated: replacing and deleting email drafts, one open question per draft (2026-12-02). Update this file at the end of every milestone._

Legend: ✅ verified by execution · 🟡 implemented, not verified live · ⬜ not started

## Milestones

| #   | Milestone                                               | State                                                          |
| --- | ------------------------------------------------------- | -------------------------------------------------------------- |
| 1   | Infrastructure and agent foundation                     | **Done**                                                       |
| 2   | Persistence and background execution                    | **Done**, gaps listed below                                    |
| 3   | **WhatsApp** as the only interface (no dashboard, ever) | 🟡 **built, never run on real WhatsApp**                       |
| 4   | Gmail, Calendar, LMS integrations                       | 🟡 Gmail + LMS + file delivery built (fakes only); Calendar ⬜ |
| 5   | Claude coding subsystem + sandboxing                    | 🟡 built, scripted Claude only (docs/CODING.md)                |
| 6   | Autonomous workflows / scheduling                       | 🟡 briefings + follow-ups built; sync workflows wait for M4    |
| 7   | ~~Dashboard~~ removed: WhatsApp + SSH + private API     | n/a                                                            |
| 8   | Hardening, recovery testing, final verification         | ⬜                                                             |

## Training-data export (2026-12-10)

Nothing new is written at runtime: `run_messages` already keeps every run's exact prompt, tool calls and tool
results, `tool_calls` the outcome of each call, and nothing deletes them. `scripts/export-training.mjs` joins them into
one JSON line per run with a label per reply (the call(s) made at that step, outcome, model). Contains message bodies:
keep the file private. ✅ logic checked on a synthetic run; 🟡 not run against a real database.

## Entrim provider (2026-12-01; see [PROVIDERS.md](./PROVIDERS.md))

✅ in tests with a fake endpoint, 🟡 **never called with a real key**. Optional paid GPT-OSS-120B route, off unless
enabled, consented to and `LLM_FREE_ONLY=false`. Next: `pnpm eval:providers` with the key, then the Dokploy variables.

2026-12-02: the owner's key does **not** list `openai/gpt-oss-120b` (only DeepSeek V4.1 Flash, GLM 5.3 and 5.3 Flash, Qwen 3.8 27B,
an embedding model), so Entrim is to be used on another model without Groq (PROVIDERS.md). Voice notes can go through
Cloudflare Whisper (`CLOUDFLARE_STT_MODEL`): ✅ unit-tested with a fake fetch, 🟡 never called for real.

## Coding tasks: repository check and message order (2026-12-01; see [CODING.md](./CODING.md))

✅ in tests, 🟡 not run in production or with a real model. Incident: `coding_start` queued the repository `your/repo`
(not found anywhere in this repository's code or history before the fix), it failed at clone, and the failure notice
reached the owner before "queued". Now names are resolved and verified (`git ls-remote`) before anything is queued, and
a coding notice waits for the reply that announced its task. Production records (`scripts/coding-incident.sql`,
2026-12-01): `gpt-oss-120b` (Groq) loaded only `coding_start`; the next call fell back to `gpt-oss-20b` (Groq, 120b
at capacity), which sent `your/repo`; the notice was sent 0.14 s before the run finished. The name was in no system,
user or earlier conversation message.

## A backup Cloudflare account (2026-11-30; see [PROVIDERS.md](./PROVIDERS.md))

Optional `CLOUDFLARE_BACKUP_ACCOUNT_ID` / `_API_TOKEN`: routes after the first account's, with its own neuron count and
refusal state (`cloudflare-backup`). Verified with a fake Cloudflare (refusal on the first account, answer from the
second, own token each). Not verified: two real accounts.

## A refused Cloudflare allowance (2026-11-30; see [PROVIDERS.md](./PROVIDERS.md))

Production: Cloudflare answered "allocation used up" with 2,140 neurons spent that UTC day (11,030 in the last 24
hours). Alfred marked its day as spent, and a call that could have waited 28 s for Groq failed instead. Now a refusal
counts nothing, one real request probes after 15, 30, then every 60 minutes (midnight included) until one succeeds,
and a failed later provider falls back to waiting for an earlier one. Diagnostics add `neuronsLast24h` and
`allocationBlocked`, and count allocation, capacity and rate-limit refusals apart.

Verified: unit tests (fake Cloudflare), real Redis snapshot, build, lint. Not verified: against real Cloudflare,
including whether its limit is a rolling 24 hours. A day already marked as spent before this deploy stays marked until
00:00 UTC unless its Redis counter is corrected.

## Smaller requests (2026-11-30)

Production calls were about 7,600 tokens against Groq's 8,000 a minute, so a task needing three calls failed once
Cloudflare was spent. Cut: history and summary 6,000 to 3,000 characters (summary at most 1,500, compaction from
6,000), catalog lines 140 to 100 characters, reference ids 600. Kept for the model, because follow-ups depend on
them: tool definitions 1,200 tokens (was 1,500) and recent actions 2,400 characters (newest first). A chat task that
has already used tools now waits up to 40 s for capacity (`LLM_ROUTING_MID_TASK_MAX_WAIT_MS`); a new message still
gives up after 20 s. A rejected call to a catalog tool that was not loaded now loads it for the retry.

Measured on a seeded busy conversation: 7,760 to 5,345 tokens, with 6 tools and 7 actions kept. Simulated with only
the two Groq models: four-call tasks finish at up to about 6,000 tokens a request (5,600 with large tool results); at
7,600 the third call is refused. Not verified: real models' tool choice and memory with less context
(`pnpm eval:live`).

## The calculator is offered, not demanded (2026-11-30)

The prompt no longer requires `util_calculate`, and in catalog mode it is always offered (`alwaysOffered` in the tool
manifest), so using it never needs a load step. No rule asks for the date tool either. The catalog now says that
an entry is not a callable function until loaded, and no longer says loading is free. Not verified: how often real models now get arithmetic wrong
(`pnpm eval:live`).

## Two models per provider (2026-11-29; see [PROVIDERS.md](./PROVIDERS.md))

Route order: Groq 120B, Groq 20B, Cloudflare 120B (up to `CLOUDFLARE_LARGE_MODEL_SHARE` of the daily budget),
Cloudflare 20B. Both Cloudflare models share one account allowance. Cloudflare's production "allocation used" code
(4006) stopped it for the day (replaced, see above). Needs the new env variables in Dokploy. A resumed run now refuses to repeat a change
it made before pausing (it forgot, so a model could redo a reminder or note after an approval).

Fixed after the first production hour: one background call taught Groq 20B a size estimate that ruled out every chat
request as too large, with no way to measure again. Now only an input clearly over the limit (15%) rules a route out.

Verified: unit tests, build, lint, simulated benchmark (heavy day: 72 of 108 calls through, from 37). Not verified:
either 20B against the real providers, or its answer quality.

## Email drafts: changes replace the old draft; no piled-up approvals (2026-12-02; see [GMAIL.md](./GMAIL.md))

✅ in tests (fake Gmail, real Postgres and MCP). 🟡 not run against real Gmail or WhatsApp.
Incident: asking for a change to a draft left the old drafts and their approvals open, so "send it" met four open
questions ("I've got 4 things waiting on you") listed as raw hashes, and "the first one" went to the model, which
guessed wrong.

- `gmail_create_draft` / `gmail_create_reply_draft` take `replacesDraftId`; new `gmail_delete_draft`. The old draft is
  deleted only after the new one exists, only if Alfred wrote it (new table `alfred_drafts`, migration
  `20261202130000_alfred_drafts`) and no scheduled email points at it.
- Pending approvals for a replaced or deleted draft are withdrawn (`retireApprovals`): `EXPIRED`, their waiting run
  cancelled silently. Creating an approval for a draft already asked about does the same to the older one.
- The "N things waiting" list shows recipient and subject (`briefApproval`), not hashes, and tells the owner to answer
  with a number. Deliberately not widened: a bare "the first one" is still not an answer (docs: only a whole-message
  yes/no counts).
- Not done: a tool to list Alfred's open drafts (so "delete all other drafts" relies on the drafts in the conversation).

## Coding tasks: no repository, any repository, files to WhatsApp (2026-12-02; see [CODING.md](./CODING.md))

✅ in tests (real git, Postgres, MCP, runner over HTTP; scripted Claude). 🟡 **Not run with a real Claude, a real GitHub
token, WhatsApp, or the rebuilt runtime image.** Complaint: Claude Code "usually only works for the Alfred repo".

- **Cause.** `coding_start` required a repository, so with nothing to name the model picked Alfred; the tool also said
  "(your own code, Alfred, included)". Separately the read token's "Repository access" is the real limit on which
  repositories exist for it (docs/CODING.md, "Finding repositories": it must be "All repositories").
- **No repository.** `repo` is optional. Without it Claude works in an empty git directory (a scratch task). The
  migration `20261202120000_coding_scratch_tasks` makes `coding_tasks.repo` nullable. Such a task has no pull request.
- **Files for the owner.** Claude is told to put finished documents in `.alfred-out/` (git-excluded, so a repository
  task's diff stays clean). The runner lists them at the end of each turn and serves one by path (`GET
/v1/tasks/:id/file`): inside the task directory only, links resolved, no `.git`, 25 MB.
  - `coding_start`/`coding_message` take `sendFiles`: the files are copied into the artifact store and ride on the
    completion notice, which the WhatsApp channel follows with the files (same hold and quiet hours as the text).
  - Otherwise the notice lists them and `coding_send_files` sends them on request (`coding_status` shows `files`).
    Recipient is always the owner's chat; the store refuses executables.
- **Guardrails unchanged:** no push credential near Claude, PRs need approval, the owner's own message must name
  someone else's repository in full.
- **Image:** python3 + venv added to `coding-runtime`.
- **Tests:** 5 new (616 total). `queue.redis` priority test is flaky under full-suite load (passes alone, unchanged).
- **Not done on purpose:** creating a brand-new GitHub repository from scratch work (needs a broader write token).

## Claude Code as a delegated coding agent (2026-12-02; see [CODING.md](./CODING.md))

🟡 **Tested with a scripted stand-in for Claude Code (real git, Postgres, Redis, MCP, HTTP) and a fake GitHub API. Not
run with a real Claude credential, a real GitHub token or a real Alfred model.**

- **Runner.** New `apps/coding-runner`, compose profile `coding`.
  - Runs Claude Code through the Agent SDK (`@anthropic-ai/claude-agent-sdk@0.3.332`, which bundles the linux-arm64
    binary), one git worktree per task.
  - Hardened container: non-root, read-only root, its own networks, configurable memory/CPU/disk. No Alfred secrets, no
    database, no Docker socket, no push credential.
  - NDJSON stream per turn; a disconnect stops Claude.
- **Queue and handler.**
  - Turns run as `coding.run` tasks on their own BullMQ queue (`alfred-coding`, `CODING_CONCURRENCY`=1). The outbox
    routes by type, so chat replies never wait behind a turn.
  - Handler: `apps/agent-worker/src/coding.ts`. Follow-ups sent mid-turn run next in the same session.
  - A worker restart mid-turn leaves the task `interrupted`, never re-run unasked.
  - Each turn ends with one WhatsApp notice built from the execution record: changes, and test claims checked against
    the Bash commands that really ran.
- **Tools.** `coding_start`, `coding_status`, `coding_message`, `coding_cancel`, `coding_diff`, `coding_create_pr`
  (approval bound to `headSha`, verified by `coding_verify_pr`).
  - They replace the M5 placeholder policies; the eval world and its 7 coding tasks were moved over, and the oracle is
    still at 100%.
  - Pull requests are published by mcp-server through the GitHub REST API (`CODING_GITHUB_TOKEN`). They are idempotent
    after an unknown outcome.
- **Data.** `coding_tasks` table (migration `20261202100000_coding_tasks`). MCP handlers now receive the call's
  idempotency key (`coding_start` dedupes on it).
- **Auth.** An API key is the default. A subscription token (`claude setup-token`) needs
  `CODING_ACCEPT_SUBSCRIPTION_TERMS=true`, because Anthropic's terms point Agent-SDK programs to API keys (quotes in
  CODING.md).
- **Tests:** 12 new (560 total, all passing with Postgres and Redis).
  - Runner (6), end to end (5), queue isolation (1).
  - Measured chat-task latency while a coding turn holds its slot: p95 65 ms, vs 152 ms idle (noise).
- **Real binary, no credential.** The real SDK and linux-arm64 Claude Code binary ran in a hardened arm64 container
  with no network and no credential. A sign-in failure is reported as `auth`; this found that the SDK throws after an
  error result, which is now handled.
- **Not verified:**
  - the full image build (the in-Docker download was too slow here)
  - a real Claude turn and its cost figures
  - `is_error` for failing commands
  - real GitHub publishing
  - Claude Code's real memory use on the VPS
  - model behaviour (`pnpm eval:live` has no coding scenario)

## Document retrieval and WhatsApp file delivery (2026-12-01)

🟡 **Tested with a fake Gmail, a fake Moodle, a fake WAHA and the fake transport, on real Postgres and real MCP. Not
run against real Gmail, the real NUST LMS, real WAHA or a real model.**

- **Artifact store** (`@alfred/integrations` `ArtifactStore`, migration `20261201100000_artifacts`): the existing
  `attachments` table gains `source` (whatsapp | lms | gmail | generated), `sourceRef` and `expiresAt`. Bytes stay in
  Postgres (persistent across deploys, in every backup). The WhatsApp inbox, LMS downloads, Gmail downloads and
  `artifact_create` all write through it: size limit, type and extension from magic bytes, executables refused,
  dedupe per source by SHA-256 + name, downloads expire `ARTIFACT_RETENTION_DAYS` after last use and are evicted LRU
  under `ARTIFACT_QUOTA_MB`; owner uploads and reports are never evicted; nothing waiting to be sent is deleted.
- **Gmail**: `gmail_list_attachments` (up to 10 emails, no bodies) and `gmail_get_attachments` (all or chosen parts,
  reused if already copied; replaces the declared-but-unbuilt `gmail_get_attachment`). Nested MIME, inline parts,
  nameless attachments, encoded names. `gmail.readonly` only. Fixed: search results always said `hasAttachments: false`
  (metadata responses have no parts; `Content-Type: multipart/mixed` is now used).
- **LMS**: `lms_send_document` takes up to 10 ids and reports per file; downloads go through the store.
- **Delivery**: `artifact_send` and `lms_send_document` wait (NOTIFY, at most ~25 s) for the gateway and report each
  file as sent / delivered / read / queued / failed. WAHA `message.ack` receipts are stored apart from acceptance
  (`channel_outbound.delivery`, `deliveredAt`), never downgraded. A file given up on, or reported undelivered, gets a
  chat message. File uploads to WAHA get a longer timeout (up to 115 s, under the 120 s crashed-send window).
  WAHA pinned to `gows-2026.10.1` (file sending is in the free Core image only from 2026.6.1).
- **Email attachments out** (follow-up, seen live: "send it and make sure you attached the attachment" could not be
  done): `gmail_create_draft` / `gmail_create_reply_draft` take `attachmentIds`; multipart/mixed with RFC 2231 names,
  sent through Gmail's multipart upload endpoint; the approval prompt lists the files; the content hash binds name,
  type and size (not the bytes). `lms_read_document` / `lms_send_document` return `artifactId`. Tested with the fake
  Gmail only; the upload endpoint has **not** been called against real Google.
- `attachment_list` filters by id, source and name and shows each file's last send outcome. Prompt line about files
  updated (send the real file, never a link; say sent only when the result says so).
- Tests: 20 new (544 total, all passing with Postgres and Redis): type sniffing and filenames, nested MIME, store
  (dedupe, restart, size, quota/LRU, retention, busy files), Gmail tools (list, download all, reuse, unknown part,
  oversized, expired sign-in, send), LMS multi-send, send waiting on a real NOTIFY, WAHA document body and receipts,
  outbox receipts, failure notices, crash resend. Live scenario `L07-find-then-send` (dev) added, **not run**.
- Limits: delivery is at-least-once (a crash between WAHA accepting a file and the row being marked sent re-sends it
  after 2 minutes). Retention is enforced at startup and on each new download, not to the minute. A follow-up
  "send it" after a search with several results gets only ids (no names, by design), so the model may look the file up
  again. Baileys has no receipts. No document generation.

## Capacity-aware routing between Groq and Cloudflare (2026-11-29; see [PROVIDERS.md](./PROVIDERS.md))

🟡 **Tested with fakes, real Redis and Postgres, and a simulated benchmark. Not run against the real providers.**

- Each call is routed by estimated cost against atomic per-minute and per-day budgets in Redis (Groq) and the neuron
  budget (Cloudflare); Groq is preferred while waiting for it beats switching.
- Empty and unreadable replies are failed inferences. Background calls leave a reserve and wait for Groq (1 min).
- Routing reasons and estimates are logged and in `GET /v1/diagnostics/llm`. `LLM_PROVIDER_TOOLS` is ignored.
- Live three-way benchmark: `LIVE_ROUTING=... pnpm eval:live` (needs keys).

## Answer checker moved out of the reply path (2026-11-29)

🟡 **Tested with scripted models, real Postgres and the real MCP tools. Not run with a real model.** Details in
[RELIABILITY.md](./RELIABILITY.md).

- Replies go out as the model wrote them: no `submit_answer`, no repair rounds, no withheld answers, no honesty
  reminder round, no keyword-based model escalation (`AGENT_ANSWER_MODE` is gone and ignored if still set).
- External actions get a confirmation line from the execution record; a run that fails after acting says what ran.
- Old checks: shadow mode only (`AGENT_SHADOW_CHECKS`, off).
- Accepted risk: an invented figure or an invented "done" is no longer stopped.
- The sections below that describe blocking checks are history.

## Made-up replies (2026-11-29)

🟡 **Tested with a scripted model; not yet observed live.** Seen live with `gemma-4-26b`: "I've drafted that" with no
tool call, then a copied "couldn't send it" from an old failure note. A draft claim now needs a successful write
(curly apostrophes included), and nothing stored for an unfinished run is shown to the model. A made-up _failure_ with
no attempt is still not detected.

## Conversation tool cache and references (2026-11-29)

🟡 **Built; tested with a scripted model, real Postgres and the real MCP tools. Not measured with a real model.**

- Catalog mode keeps recently used tool definitions per conversation (`conversations.activeTools`, migration
  `20261130120000_conversation_tool_cache`): `AGENT_TOOL_CACHE_TOKENS` (1500, 0 = off), most recently used kept, a
  definition that changed or disappeared is dropped. `use_tools` still loads anything else. Calling an unloaded tool
  loads it without running it. Permissions and approvals are unchanged.
- Each run gets the identifiers earlier runs of the conversation used (draft ids, content hashes, reminder ids; last
  24 h, about 300 tokens at most). Only identifier-shaped values, never text from a result.
- `CLOUDFLARE_THINKING=off` sends `chat_template_kwargs.enable_thinking=false`. Cloudflare's schema lists that object
  without naming its keys; the key is from Google's Gemma template. Check with `pnpm eval:providers` before relying on it.

Benchmark, scripted shortest-route model (`pnpm bench tests/bench/tool-cache.bench.ts`), five messages, mechanics only:

|           | model calls | prompt tokens (estimate) | discovery steps | repeat lookups | tasks done |
| --------- | ----------- | ------------------------ | --------------- | -------------- | ---------- |
| cache off | 17          | 32,583                   | 6               | 1              | 5/5        |
| cache on  | 13          | 27,157                   | 3               | 0              | 5/5        |

Real traffic before this change (`gemma-4-26b`, 2026-11-29, five consecutive email requests): 16 model calls, 80,212
input and 7,744 output tokens, 8 `use_tools` calls, 3/5 succeeded (one 2-minute limit, one rate limit). The outputs of
about 1,000 tokens or more were all in the two failed requests. Latency, reasoning tokens and waits were not recorded
in that report; `scripts/recent-runs.mjs` prints them now.

Still to measure: `LIVE_VARIANTS=catalog,catalog-cache pnpm eval:live` (real model; it has no Gmail scenario).

## Catalog mode: load tools without asking (2026-11-29)

🟡 **Wording change only; the model's behaviour has not been measured (`pnpm eval:live`, no Gmail scenario yet).**
Seen live: "send it" got a question about loading the email tool instead of the approval prompt.

## Shorter delays (2026-11-29)

🟡 **Tested with the fake transport only.** `WHATSAPP_QUIET_MS` now defaults to 0. Between two sends there is still a
pause of 1 to 1.5 s (was 1.5 to 2.3 s), and the 20-a-minute cap stays. Trade-offs in [EVENTS.md](./EVENTS.md).

## Replies stay on the latest message (2026-11-29)

🟡 **Built and tested with fakes and real Postgres; not yet observed on the live assistant.** Fixes late and
out-of-order replies: per-run history, chat rate limits fail at once, messages older than 5 minutes are skipped.

## Inference failover: Cloudflare Workers AI (2026-11-29; see [PROVIDERS.md](./PROVIDERS.md))

🟡 **Built; tested with fakes, real Postgres and real Redis; never run against the real Cloudflare endpoint, and no
live comparison with Groq has been run.**

- Router with per-model rate state, circuit breaker, and an atomic daily neuron budget; Cloudflare only with explicit
  data consent. Provider, switches, neurons and latency in the diagnostics.
- Next: `pnpm eval:providers` with real credentials, then enable in Dokploy.

## CLI programs: GitHub CLI (2026-11-28; see [CLI.md](./CLI.md))

🟡 **Built; tested against gh's real docs (2.54.0 + 2.104.0) and in the real hardened container; never run with a real
GitHub token or a real model.**

- Tools: `cli_list`, `cli_search`, `cli_help`, `cli_execute`, `cli_read_output`, and `cli_execute_write` (approval,
  `CLI_ALLOW_WRITES`). Command knowledge lives in Postgres (`cli_programs`, `cli_commands`, migration
  `20261130110000_cli_registry`): built from `gh help reference`, help cached per version, ranked full-text search.
- `apps/cli-runner`: isolated container, the only holder of `GH_TOKEN`; gh 2.104.0 pinned with checksums; policy
  checked twice. Compose profile `cli`.
- 2026-11-30: output over 3,000 characters is cut to 2,500 inline (was 8,000 and 4,500), and `cli_read_output` pages
  2,000 by default. The `cli_execute` hint finds shared repositories too and trims commit lists. Its commands were run
  with real gh; whether the model follows the hint is untested.
- Tests: parsers on real fixtures, validation and bypass attempts, a sandbox (env, timeout, output cap, redaction),
  the runner (fake and real gh), 10 DB/MCP/agent tests (multi-step CI investigation, untrusted output, approvals,
  context independent of registry size). Benchmark: `tests/bench/cli-discovery.bench.ts`. Live scenarios G01–G02,
  H-G03–H-G04.

## Event-driven harness (2026-11-28; see [EVENTS.md](./EVENTS.md))

✅ LISTEN/NOTIFY wakes every cross-process consumer, and `wakeable()` arms timers for known due times. A reconciliation
pass at most once a minute catches lost wake-ups and missing triggers; each process checks its triggers at startup.
Interactive runs outrank background ones in the queue, and a shared Redis rate gate keeps background LLM calls from
spending the Groq budget the owner needs. Recovery is tested on real Postgres (`recovery.db.test.ts`, 11 tests):
killed LISTEN, rollback, downtime, lost NOTIFY, restart before a timer, two workers, dead worker. Harness benchmark
(scripted model): notification delivery 4.5 s -> 32 ms, follow-up lateness 13 s -> 48 ms, idle table reads 466/min ->
30/min. **Production latency not measured yet**: use `GET /v1/diagnostics/latency` before/after the deploy.

## Agent architecture audit (see [AGENT_AUDIT.md](./AGENT_AUDIT.md))

Evidence tooling shipped: per-call retry/wait, `finish_reason`, provider rate-limit headers and LLM failure causes are
recorded; `GET /v1/diagnostics/llm` summarises model usage, stage latency and failures from production data. Architecture
options are switchable by env and measured by a real-model suite, `pnpm eval:live` (30 WhatsApp-style scenarios, dev and
held-out, outcome-based scoring, 7 variants). The keyword tool router and the rule-heavy prompt were removed. **No real-model
number exists yet**: the baseline needs a Groq key and about 450k tokens per variant.

## NUST LMS / Moodle (2026-11-28; setup, Dokploy steps and diagnostics in [LMS.md](./LMS.md))

🟡 **Built and tested against a fake Moodle (21 unit + 24 DB/MCP tests); never signed in to the real NUST LMS.**
Verified live, unauthenticated: lms.nust.edu.pk has web services and mobile web services enabled (app login), and
`/login/token.php` + `/webservice/rest/server.php` answer. Found and fixed on the way: NUST's TLS lacks RFC 5746
secure renegotiation, which Node 24 refuses; the LMS client alone allows the legacy handshake (certs still verified).

- `@alfred/integrations/moodle`: typed read-only client (explicit function allowlist, nested REST encoding, zod
  response validation, single-flight login, one re-login on an expired token, never retries rejected credentials,
  bounded retries/concurrency, sanitized errors, same-origin size-capped file download with the token in the POST
  body), sync engine (per-resource `sync_states`, idempotent upserts by Moodle id + content hash, `record_changes`,
  removal only after a complete listing, calendar overrides, incremental contents, request budget), diagnostic.
- `mcp-server`: 12 tools (`lms_status`, `lms_courses`, `lms_course_overview`, `lms_deadlines`, `lms_assignment_details`,
  `lms_search_materials`, `lms_read_document`, `lms_send_document`, `lms_announcements`, `lms_grades`, `lms_refresh`,
  `lms_notification_preferences`); `node dist/lms-check.js` diagnostic. Token sealed with `CREDENTIAL_ENCRYPTION_KEY`.
- Documents: one extractor for WhatsApp uploads and LMS files (`@alfred/integrations` `extractDocument`): PDF with page
  markers, DOCX, PPTX with slide markers, text; magic-byte checks; bounded ZIP reader (zip-bomb guard).
- `agent-worker`: `lms.sync` task (BullMQ) per interval slot that calls `lms_refresh` (no credentials in the worker);
  `AcademicScheduler`: grouped change notifications, deadline reminders, overdue alerts, academic briefing, all
  deterministic, all off until the owner enables them, first sync is a silent baseline.
- Migration `20261129160000_lms_moodle`. Config `LMS_*`; `CREDENTIAL_ENCRYPTION_KEY` is now validated to decode to
  32 bytes (the earlier production crash). Old placeholder LMS tool names in the manifest/evals were replaced.
- **Not measured:** live model behaviour. Six LMS scenarios exist (`tests/live/scenarios.ts`, L01-L06) but no Groq key
  was available here. Run: `LIVE_MODELS=120b=openai/gpt-oss-120b LIVE_VARIANTS=catalog
LIVE_ONLY=L01-whats-due,L02-instructions,L03-reminder-prefs,L04-grades-hidden,L05-send-slides,L06-announcement-injection pnpm eval:live`
  (needs `GROQ_API_KEY` and the test database).

## Gmail (2026-11-28; setup and use in [GMAIL.md](./GMAIL.md))

🟡 **Built and tested against a fake Gmail (8 DB-backed tests), never against real Google.**

- Live tools in `mcp-server` (`tools/gmail.ts`): search, unread, read message/thread, drafts (new and reply), send
  (approval bound to the draft content hash, verified in Sent), schedule (approval of draft + time), list/cancel
  scheduled. `ScheduledEmailSender` sends due emails at most once (PENDING -> SENDING claim; draft re-checked; unknown
  outcome -> `UNKNOWN`, never retried) and notifies the owner of every outcome. Migration `20261129150000_scheduled_email`.
- Connect flow: `POST /v1/integrations/google/connect` (owner token) -> consent URL; public
  `GET /v1/integrations/google/callback` (single-use state + PKCE). The API forwards to private `/internal/google/*`
  routes on `mcp-server`, which alone holds the credential key and now joins the `egress` network.
- Approval previews are wired (`previewTool`): the worker calls the read-only preview tool when a run pauses, and the
  WhatsApp prompt for an email shows recipients, subject and body (and warns if the draft changed).
- Not yet: `GoogleOAuthService` itself is still untested (needs a fake token API), important-mail sync/classification,
  labels/archive, Calendar (attachments: see 2026-12-01). The model's use of these tools has not been measured with `pnpm eval:live`.

## Reply latency (2026-11-28)

Plumbing around the model was cut without touching authorization, approvals or delivery guarantees (369 tests pass with
Postgres and Redis). **Not measured on real WhatsApp yet**: compare `GET /v1/diagnostics/llm` stage latency before/after.

- Wake-ups instead of polls: migration `20261129140000_wakeup_notify` adds NOTIFY triggers (new outbox event; run status
  change; new approval). `listen()` in `@alfred/database` wakes the OutboxDispatcher (agent-worker) and Settler (gateway);
  (the fallback polls were removed later, see EVENTS.md). The WhatsApp outbox drains as soon as something is enqueued; the inbox flushes exactly
  when the quiet period ends. `WHATSAPP_QUIET_MS` default 4 s -> 2 s. The pre-send typing pause is gone entirely.
- Worker: task claim+read is one query; run startup queries run in parallel; the opening context is one `createMany`;
  telemetry rows (model usage, task events) are written off the critical path and awaited once at the end; conversation
  compaction no longer holds the worker slot. `CURRENT_TIME` is the last line of the system prompt (cacheable prefix).
- Fixed: a run was marked SUCCEEDED before its reply was stored, so the settler could send "Done." instead of the answer.
- `util_calculate` takes `response_mode` (`direct` | `continue`). With `direct`, as the only call in a response, the tool's
  `answer` is the reply and no further model call is made (gated by `directAnswer` in the manifest). The model chooses;
  **its choice has not been measured with `pnpm eval:live`**.

## Single-user + WhatsApp-first assistant (this change; details in [WHATSAPP.md](./WHATSAPP.md))

**Single user by construction.** The `users` table and every `userId` column are gone (migration
`20261129100000_single_user_whatsapp`; it drops columns, so back up before deploying over a database with data). No
registration, roles, tenants or billing ever existed beyond that. A DB test fails if a user/tenant table or column returns.
Approval origin `dashboard` is now `api`. The planned web dashboard is cancelled.

**Built and tested (66 new tests; 334 total, with Postgres and Redis):**

- `packages/whatsapp`: provider-neutral channel. Owner-only `authorize()` (phone/LID canonicalisation, groups, broadcasts,
  echoes, staleness); durable inbox (dedupe by provider id, media processing, burst merging, crash recovery); durable paced
  outbox (ordered, idempotent, retried, held while offline, chunked); plain-language approvals (deterministic matcher,
  shown-before-answerable, several pending, quoted replies, voice approval off by default); run results, approval prompts
  and notifications delivered by a settler; link-state persistence and out-of-band alerts.
- Transports: **WAHA/GOWS** (HMAC-SHA512 webhook verification, payload mapping, LID resolution, restricted media download,
  session keep-alive/restart) tested against a fake HTTP layer; **Baileys** (opt-in, not a dependency) with an
  AES-256-GCM sealed session store tested with a stand-in library.
- Media: Groq speech-to-text, text-to-speech, vision; PDF/text extraction (`unpdf` 1.9.1, verified inside the production image).
- `packages/scheduler`: deterministic follow-up schedule, fixed-template briefings (morning/evening/weekly, DST-correct),
  responsibilities service, and a scheduler loop in the worker (exactly-once slots, missed slots skipped, idempotent reminders).
- MCP tools: `responsibility_add/list/update`, `briefing_schedule/list/cancel`, `artifact_create/send`,
  `attachment_list/read` (declared in the policy manifest, output schemas, UTC + local times).
- `apps/whatsapp-gateway` + compose profiles `whatsapp` and `waha` (off by default: `WHATSAPP_PROVIDER=none`, risk
  acknowledgement required); private maintenance endpoints under `/v1/channels/whatsapp`; `pnpm whatsapp:link`.

**Not verified (read WHATSAPP.md §6):** it has **never connected to real WhatsApp, real WAHA, or real Groq audio/vision**.
Baileys is the least verified part. Several WAHA details come from documentation only (send response shape, LID lookup
path, typing endpoints, which features are core-edition). Voice replies are WAV files, not push-to-talk notes.
The chat-style system prompt and the plain-language approval matcher are untested against real conversations.
Not built: Word/Excel reading, PDF generation, video, groups (by design), a way to answer a reconciliation prompt in chat.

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

## Milestone 4 foundations (built mid-way; Gmail/Calendar/LMS are not connected)

`Notification` rows are now delivered to WhatsApp through the gateway's `NotificationChannel`.

Built and tested (47 tests, `packages/integrations`):

- AES-256-GCM credential sealing with key versions and per-row AAD (`crypto.ts`), SSRF-safe HTTP client with
  host allowlist, connect-time private-address blocking, redirect re-checks and size limits (`net-guard.ts`),
  DST-correct time-zone and free-slot maths (`time.ts`).
- Gmail: message/header/body parsing (HTML stripped, invisible characters removed), deterministic
  classification (user rules, academic domains, promotional, action-required), RFC 5322 draft composition with
  header-injection checks and a **content hash** that will bind an approval to the exact draft that gets sent.
- Notification service (dedupe key per fact, quiet hours defer instead of drop) and dispatcher (delivers through the WhatsApp gateway when enabled).
- Account/credential service (encrypted tokens, `NEEDS_REAUTH` + one notification per failure) and Google OAuth
  with PKCE, single-use `state`, minimum scopes per feature, token refresh and revoke (**written, not yet tested**:
  needs a fake token API; it compiles but has had no tests).
- Schema + migration for accounts, credentials, OAuth state, sync state, email records, importance rules, calendar
  refs, academic courses/records/changes, notifications, settings, automations; tool policies for ~30 new
  Gmail/Calendar/LMS/automation tools (declared in the manifest, so they are invisible until implemented).

**Not built yet (as of this section; Gmail and the Moodle LMS have since been built, see above):** Calendar API client and tools, Gmail importance sync, the Playwright/Qalam path, automation proposal/confirmation.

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
4. Unconfirmed → confirmed memory review exists only as API endpoints (and the agent can ask you in chat).
5. No SSE/WebSocket (not needed: there is no dashboard). Approval requests, results and failures are pushed to
   WhatsApp when it is enabled; with it off you must poll `/v1/approvals`. A run that needs **reconciliation** is
   announced, but resolving it is still done through the API (`POST /v1/tasks/:id/reconcile`).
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
- Three model profiles: `fast` (background, summaries), `reasoning` (escalation, briefings) and `chat` (live WhatsApp
  conversation, `GROQ_MODEL_CHAT`; unset = shares the reasoning model). A different chat model needs its own prices.

## Next

1. **Run it for real**: enable WAHA with a dedicated number, send "hello", a voice note, a PDF; fix the small
   provider-specific differences that only real traffic shows. Then `pnpm eval` with your Groq key.
2. Milestone 4: Gmail, Calendar and LMS (so briefings and "important email" alerts have something to say).
3. Milestone 5: coding subsystem; 8: hardening (including a kill-9 drill for the gateway and a WhatsApp outage drill).
4. Daily/monthly budget accounting from `ModelUsage`.
