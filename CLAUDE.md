# Alfred – working notes for Claude Code sessions

Read `docs/IMPLEMENTATION_STATUS.md` first (what is done/verified/next), then `docs/ARCHITECTURE.md`.
Update the status file at the end of every milestone.

## Commands (use Node 24: `source ~/.nvm/nvm.sh && nvm use 24`)

- `pnpm build` – `tsc -b` over every project reference (this is the typecheck)
- `pnpm lint` · `pnpm test` (Vitest, runs TS sources through aliases; no build needed)
- `pnpm db:generate` / `pnpm db:migrate` – Prisma (needs `DATABASE_URL`). New migration without a TTY:
  `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script > <dir>/migration.sql`, then `migrate deploy`
- `eval "$(./infrastructure/deployment/test-db.sh)"` then `pnpm test` runs the DB/Redis suites (never your real DB)
- `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis mcp-server`

## Rules that must not erode

- Core (`agent-core`, `permissions`, `contracts`) must not import NestJS, WhatsApp, Prisma
  or a concrete LLM provider. Infrastructure plugs in through ports.
- **Policy lives in `packages/permissions/src/manifest.ts`.** Never derive authorization from MCP
  descriptions/annotations. A tool without a manifest entry must stay unusable.
- Account for an approval is derived by `accountFor(policy, args)` on BOTH sides. Never pass an
  account separately.
- Tool results/emails/web content are untrusted data. They are wrapped (`untrusted: true`) and
  can never change permissions. Keep it that way when adding integrations.
- Side-effecting tools are never auto-retried. Unknown outcome => reconcile, don't repeat.
- No hardcoded model names or prices (env only). No fabricated integration data: demo/mock code
  is labelled as such (`demo_` tools, `ScriptedProvider`).
- Never log tokens, cookies, message bodies (see `packages/observability` redaction).
- Pin exact dependency versions; Prisma stays on 7.10.x (npm `latest` is an 8.0 RC).
- pnpm blocks dependency install scripts: `allowBuilds` in `pnpm-workspace.yaml` is an explicit
  allowlist (`@scarf/scarf` telemetry is denied on purpose).

- Task state changes go through `TaskService.transition/requeue` only (guarded UPDATEs + events + outbox).
  Never set `Task.status` directly. Queue delivery only via the outbox, never `queue.add` from a request.
- A side-effecting tool call must be journaled BEFORE execution (`RunJournal`); never add a code path that
  re-executes one after a crash. Unknown outcome => `RECONCILIATION_REQUIRED`.
- Anything returned by the API must use explicit `select`s: approval grants/nonces are never exposed.
- Don't throw inside a Prisma `$transaction` after writing something you want to keep (it rolls back).

- **Single user, no dashboard.** No `userId`/tenant columns, no registration, no roles, no billing, no web UI or app:
  WhatsApp is the interface; administration is SSH plus the owner-token API. A DB test fails if the schema grows a user table.
- **Provider-specific WhatsApp code lives only in `packages/whatsapp/src/transports/`.** Everything else uses the neutral
  `InboundMessage`/`WhatsAppTransport`. The agent harness must never learn a JID, a webhook or a provider name.
- WhatsApp is unofficial and off by default (`WHATSAPP_PROVIDER=none`, risk acknowledgement required). Baileys is not a
  dependency; never add it (or any "baileys-*" fork) without the user's explicit approval (see docs/WHATSAPP.md).
- Owner-only: every inbound message passes `authorize()` before anything is stored. Approvals by chat are decided by
  deterministic code (`intent.ts`), never by a model; only a message that is entirely a yes/no counts. Never widen it.
- **Event-driven, no polling** (docs/EVENTS.md): cross-process hand-offs are a committed row + a row-level NOTIFY trigger
  (UPDATE triggers only `WHEN` the column changed, or a consumer wakes itself forever); consumers use `wakeable()` and
  return their next due time; `wakeable()` adds a once-a-minute reconciliation as the safety net. Never add a
  `setInterval` loop (a test fails). Background LLM calls go through the shared rate gate (`withPriority`).
- **CLI programs** (docs/CLI.md): policy per program in `packages/cli/src/programs/*.ts` (allowed commands, read/write,
  refused flags), enforced in mcp-server AND again in `apps/cli-runner`, the only holder of CLI credentials. Never
  run a CLI anywhere else, never through a shell, never store command output or model syntax as documentation.
- Nothing is sent to WhatsApp inline: always enqueue into `channel_outbound` (idempotent key). Only the owner's chat is a recipient.
- **Intelligence belongs to the model; the harness enforces.** Do not add keyword/regex routing, special-case conversational
  rules, per-phrase handlers or response templates to fix one bad conversation (docs/AGENT_AUDIT.md says why). Fix the
  context, the tools or the prompt principles, and prove it with `pnpm eval:live` (dev scenarios to tune, held-out to
  confirm). Deterministic code is for authorization, validation, scheduling, idempotency, limits and verification.
- The model's reply is delivered as written (`docs/RELIABILITY.md`). `grounding.ts` is shadow-only evaluation: never make
  it blocking again, never add words or exceptions to it, and never add a mandatory second model call to check answers.
  Action confirmations come from the execution record (`confirm.ts`). Run `pnpm test` (the 60-task oracle must stay at
  100%) and, with a key, `pnpm eval:live`.
- Tool contracts: structured output with a declared `outputSchema`, and every instant returned in UTC AND local time
  (`<name>Local`). External-action tools need a `verify` policy + verifier tool.
- When editing files with a script, assert that every replacement matched: prettier reflows code and a silent
  no-op replace has bitten this repo several times.
- **Ask the owner before anything resource-heavy.** STOP and get explicit approval before running a test or operation
  that needs substantial storage (more than ~500 MB of downloads, datasets, model weights, generated files or caches
  that outlive the task) or compute (training, large batch inference, any GPU use, a build or job expected to run
  longer than ~10 minutes, more than ~4 parallel jobs, or more than ~4 GB of memory). The request must state: (1) what
  you want to run and why, (2) estimated compute cost (runtime, CPU/GPU, memory), (3) estimated storage cost (size,
  and whether it will be cleaned up), (4) the cheaper alternative you considered. Wait for a clear yes. If it is not
  given, use the lighter alternative or report that the test could not be run. Routine work (small unit tests,
  `pnpm build/lint/test`, reading files, small package installs, the `test-db.sh` containers) needs no approval.

## Gotchas learned

- Node 23 breaks Prisma's preinstall; use Node 22.12+/24.
- MCP v2: `createMcpHandler` is stateless (fresh `McpServer` per request); node adapter is
  `@modelcontextprotocol/node` (`toNodeHandler`). Request `_meta` is `ctx.mcpReq._meta`.
- BullMQ 6 needs `ioredis` as a peer dependency; queue connection is an options object, `maxRetriesPerRequest: null`.
- Vitest runs DB suites serially (`fileParallelism: false`); they TRUNCATE `alfred_test` only (helper refuses other DB names).
- Prisma-returning service methods must be `async` or TS cannot name the inferred type (TS2883).
- Dev ports are 5433 (Postgres) / 6380 (Redis) to avoid clashing with local services.
- NestJS app uses explicit `@Inject(TOKEN)` everywhere; Vitest (esbuild) does not emit decorator
  metadata, so implicit constructor injection would silently fail in tests.
- A shell guard blocks commands containing destructive-looking text (even inside heredocs);
  create such files with the Write tool.
