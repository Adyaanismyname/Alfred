# Alfred – Architecture

Alfred is a self-hosted, single-user, event-driven personal agent. This document is the
source of truth for boundaries, trust, contracts and failure behaviour. Status of each part
lives in [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md).

## 1. System view

```
 You ── WhatsApp ──► WAHA (GOWS)  ──signed webhook──► whatsapp-gateway ──┐   ┌── private docker network ─────────────┐
                     (or Baileys inside the gateway)   ▲  │ durable outbox  ├──►│ postgres (pgvector)   redis (BullMQ)  │
                                                       │  ▼                 │   │                                       │
 You ── SSH / curl ─► (proxy: Traefik or nginx) ─► api (maintenance only) ──┘   │ agent-worker ──► Groq (egress only)   │
                                                                                │   │ scheduler: briefings, follow-ups  │
                                                                                │   └─► mcp-client ─► mcp-server        │
                                                                                │ coding-runner (M5, docs/CODING.md)    │
                                                                                └───────────────────────────────────────┘
```

- **There is no dashboard, frontend or mobile app.** WhatsApp is the daily interface. The `api` is a private,
  owner-token maintenance surface (health, QR linking, approvals from SSH, runs, memory). Single user by construction:
  no user table, no `userId` columns, no registration, no roles, no billing (a test asserts the schema stays that way).
- **whatsapp-gateway** (compose profile `whatsapp`, off by default) is the only process that knows WhatsApp exists.
  Provider specifics live in `packages/whatsapp/src/transports/`; everything else works on a neutral `InboundMessage`.
  The agent harness never sees a provider, a JID or a webhook.
- The gateway and the agent worker never call each other. They meet in Postgres: inbound messages become runs
  (`RunService`), and results, approval requests and notifications become rows in a durable outbox that the gateway sends.

- **nginx is the only public ingress.** It terminates TLS and routes by hostname, so other
  apps can be hosted on the same VPS (see `infrastructure/nginx/`, `docs/DEPLOYMENT.md`).
- **api** authenticates (owner-only), creates durable agent runs, enqueues work, streams
  events. It never runs the agent loop inside a request.
- **agent-worker** runs the agent loop (our code, `packages/agent-core`).
- **mcp-server** is the only component that touches integrations. It enforces its own policy. It holds the
  credential key, talks to Google over the `egress` network and sends scheduled emails (see GMAIL.md). It also holds
  the LMS credentials and runs the read-only Moodle sync; the worker only schedules it (`lms.sync` task -> `lms_refresh`
  tool) and turns synced changes into notifications without a model (see LMS.md).
- Postgres is the source of truth. Redis holds queues/scheduling/ephemeral coordination only.

## 2. Package boundaries (dependency direction →)

```
contracts ← permissions ← agent-core ← mcp-client (adapter)
contracts ← llm-provider (interface at root, Groq at `@alfred/llm-provider/groq`)
agent-core → contracts, permissions, llm-provider (interface only)
apps/*     → anything above; packages never import apps
database   → prisma only; agent-core never imports it (it depends on ports)
```

`agent-core` has no knowledge of NestJS, WhatsApp, Prisma or Groq. It talks to ports:
`LlmProvider`, `ToolGateway`, `PermissionEngine`, an event callback. Adapters implement ports.

## 3. Trust boundaries

| Boundary               | Trusted side | Untrusted input                           | Enforcement                                                                                      |
| ---------------------- | ------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Client → api           | api          | request body                              | owner bearer token, zod validation, rate limit                                                   |
| WhatsApp → gateway     | gateway      | every message, media file, webhook        | HMAC-signed webhooks; `authorize()` owner-only gate before anything is stored; see WHATSAPP.md   |
| LLM → agent            | agent-core   | model output (tool names, args)           | JSON parse, registry lookup, deterministic permission engine                                     |
| Tool result → LLM      | –            | emails, LMS text, web pages, repo content | wrapped as `untrusted` data, size-capped; can never alter policy                                 |
| agent → MCP server     | mcp-server   | tool calls                                | bearer token, private network, **independent** policy + HMAC approval-grant check                |
| coding-runner → Claude | Alfred       | Claude actions, repo contents             | container isolation, no Alfred credentials, no push token; publishing needs approval (CODING.md) |

Policy is **declared once** in `packages/permissions/src/manifest.ts` and consumed by both the
agent and the MCP server. MCP tool descriptions/annotations are never used to authorise.
A tool absent from the manifest cannot be registered on the server and is invisible to the agent.

## 4. Approvals

An approval is bound to `sha256(canonicalJson({tool, account, args}))` plus an expiry and a
nonce, and is signed (HMAC-SHA256) by the backend. The MCP server re-verifies signature, hash,
expiry and consumes the nonce (single-use). Changing any argument, the account, or replaying a
grant fails. Approval pauses the run (`waiting_approval`); no worker is held while waiting.

## 5. Agent loop (implemented in `agent-core`)

1. Receive request/event → create run (`RunService.start`: user message + run + task + outbox row in one transaction).
2. Load history/memory (`buildInitialMessages`: confirmed memories + budgeted conversation + rolling summary). The
   run's own message is always last, later messages are left out, and each earlier one is followed by its reply or a
   note that it got none.
3. Offer manifest-allowed tools, translated MCP → function schemas. In catalog mode the model loads them with
   `use_tools`; recently used definitions carry over to the conversation's next run within a token budget.
4. Call LLM. Record usage/cost/latency.
5. For each requested tool call, in order: parse args → registry lookup → duplicate/loop check →
   permission decision. Consecutive allowed read-only calls run concurrently (bounded);
   side-effect calls run alone, in order. A call needing approval **suspends** the run.
6. Tool results go back as `tool` messages carrying the original `tool_call_id`.
7. Repeat until: final answer, approval needed, or a limit
   (iterations, tool calls, context, output tokens, duration, cost, parallelism, delegation depth).

Side-effecting calls are never retried automatically. A timeout/disconnect during one yields
`unknown_outcome`, which the model is told not to retry (the run stops in `RECONCILIATION_REQUIRED`; a human resolves it).

## 6. Failure and recovery

- **Process crash mid-run:** the message list is the state; `runAgent` resumes from any message
  list and first resolves outstanding tool calls (M2 persists messages and tool-call rows with
  idempotency keys _before_ executing side effects).
- **Redis down:** api reports not-ready; enqueue fails fast; the transactional outbox keeps events pending and re-delivers them with backoff.
- **Postgres down:** readiness fails; workers back off; nothing is acknowledged that was not stored.
- **MCP server down:** client reconnects once for read-only calls; side-effect calls are not replayed.
- **Provider rate limit:** classified, retried with exponential backoff + jitter, honours `retry-after`.
- **Chat replies are on time or not at all:** a WhatsApp run that is rate-limited, or first picked up more than
  5 minutes after it was sent, fails and the owner is told, unless it already asked for approval or did something.

## 7. Database

Prisma schema: `packages/database/prisma/schema.prisma`. M1 ships the run/tool-call/approval/
audit core; later milestones add conversations, memory (pgvector), tasks, integrations, etc.,
each in its own migration. Timestamps are UTC (`timestamptz`).

## 8. Decisions

| #   | Decision                                                      | Reason                                                            |
| --- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| D1  | ESM + `tsc -b` project references, packages export `dist`     | Nest 12, MCP v2, Prisma 7 are ESM; decorator metadata needs `tsc` |
| D2  | TypeScript 6.0.3, Node ≥22.12 (Docker: Node 24 LTS)           | stable; TS 7 not evaluated for Nest decorators                    |
| D3  | MCP SDK v2 (`@modelcontextprotocol/server                     | client                                                            | node`), stateless `createMcpHandler` | required by brief; stateless fits private HTTP and scaling |
| D4  | Prisma pinned to 7.10.1 (CLI and client)                      | npm `latest` is 8.0 RC; no RCs in the foundation                  |
| D5  | Policy manifest shared as code, not read from MCP annotations | annotations are untrusted                                         |
| D6  | Model names and prices come from env, never defaulted         | models/prices change                                              |
| D7  | nginx + external-style `edge` network                         | user hosts other sites on the same VPS                            |
| D8  | No LangChain/etc.                                             | our loop is ~400 lines and fully testable                         |

## 9. Durable execution (Milestone 2)

```
API / WhatsApp gateway / scheduler
  │  one DB transaction: Message + AgentRun + Task(QUEUED) + OutboxEvent
  ▼
Postgres ──► OutboxDispatcher ──► BullMQ (Redis) ──► TaskRunner (claim) ──► handler
   ▲  ▲                                                 │ heartbeat every 10s, cancel/timeout via AbortSignal
   │  └── Reaper: stale RUNNING → requeue | reconcile;   ▼
   │       lost QUEUED → republish; expired approvals    outcome → task state (validated transitions)
   └───────────── RunMessage log + ToolCall journal (written BEFORE a tool executes)
```

- **Three separate things.** `AgentRun` = the LLM conversation/accounting; `Task` = the durable unit of
  work with lifecycle, attempts, dependencies and events; BullMQ job = a disposable delivery token.
  Postgres is authoritative; losing Redis loses nothing (the reaper republishes).
- **Lifecycle** (`task-engine/state-machine.ts`): CREATED → QUEUED → RUNNING → {SUCCEEDED, FAILED, CANCELLED,
  TIMED_OUT, WAITING_APPROVAL, WAITING_AUTH, RECONCILIATION_REQUIRED, back to QUEUED for retry}. Every
  transition is a guarded `UPDATE ... WHERE status IN (...)`, so two workers can never both win.
- **Retries** are decided by us, not BullMQ (`attempts: 1`): bounded exponential backoff with jitter, only
  for retryable failures (rate limit/timeouts/5xx). Auth/bad-request failures fail at once.
- **Approvals pause the task, not a worker.** The run ends its invocation in `WAITING_APPROVAL`; approving
  re-queues it. Approval requests carry the exact args; an approval is decided once (atomic
  `PENDING → X`), expires, and its grant is consumed in the journal _and_ in the MCP server's durable nonce table.
- **Crash safety for side effects.** `beginToolCall` commits a `ToolCall` row (and consumes the approval)
  before the tool is invoked. After any crash: a side-effecting call in `RUNNING` is never re-executed; the
  task goes to `RECONCILIATION_REQUIRED`, and `POST /v1/tasks/:id/reconcile` records whether it happened so
  the model continues with a definite fact. Read-only calls are simply retried.
- **Dependencies:** a task with unmet dependencies stays `CREATED`; success releases dependents; failure or
  cancellation cancels them transitively.
- **Memory:** `Memory` rows carry kind, status (`PROPOSED` for model inferences, `CONFIRMED` for user-stated
  or user-confirmed), source, confidence, provenance and optional expiry. Only confirmed items enter the system
  prompt. Deadlines etc. are relational queries; pgvector (untyped `vector` column, per-row `embeddingModel`)
  is only for fuzzy recall and is opt-in. Conversation context is budgeted and older turns are compacted
  into a rolling summary by the cheap model, with the transcript framed as data.

## 10. WhatsApp channel and personal-assistant behaviour

See [WHATSAPP.md](./WHATSAPP.md) for risks, setup and operation. Shape:

```
WhatsApp ─► transport (WAHA | Baileys | fake) ─► authorize() ─► channel_messages (dedupe, RECEIVED)
   ─► media: STT / vision / PDF text ─► BUFFERED ─► batcher (quiet period) ─► approval intent? ─► ApprovalService.decide
                                                                          └─► RunService.start (key wa:<id>) ─► worker
worker ─► run result / approval request / notification ─► Settler ─► channel_outbound ─► paced sender ─► transport
scheduler (in agent-worker): briefings ─► runs;  responsibilities due ─► Notification ─► outbound
```

- Everything is a durable row: nothing is held in a process's memory that would lose a message on restart.
- The **outbox** is the only way anything reaches you: ordered, paced, idempotent by key, retried, held while the link is
  down, with an out-of-band alert if delivery is impossible.
- **Responsibilities** are Alfred's memory of what you must do. The model supplies a title and a due time; _when_ to
  remind you is code (`packages/scheduler/src/followup.ts`).
- **Briefings** are runs started by the scheduler from fixed templates, so a prompt injection cannot create standing instructions.
- Time-driven work lives in the always-on `agent-worker` so it keeps happening when your phone and laptop are off.

## 11. Milestones

See IMPLEMENTATION_STATUS.md for per-milestone state.
