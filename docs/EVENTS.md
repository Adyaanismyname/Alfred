# Events and wake-ups

Alfred is event-driven. A component runs when something happened (a NOTIFY), or at a due time it knows about. A
**reconciliation pass at most once a minute** backs both up, so a lost wake-up, a missing trigger or a row changed by
hand costs at most a minute, never a lost reminder. Reliability comes first: the events carry the latency, the
reconciliation carries the guarantee. `packages/database/src/wakeups.test.ts` fails if a `setInterval` loop appears
in any source file. The one exception is the task heartbeat, which sends a liveness signal and doesn't wait on
anything.

## The model

- **Postgres is the source of truth, and the committed row is the event.** It's durable, ordered by its own keys and
  timestamps, carries the correlation id of the run or task that caused it, and survives crashes. There is no event
  store or broker beyond Postgres and Redis.
- **NOTIFY only wakes.** A trigger raises a payload-less NOTIFY when the row commits. Consumers re-read and claim with
  a guarded UPDATE (`SKIP LOCKED`, `status = 'PENDING'`, dedupe keys). That makes a duplicate or lost wake-up
  harmless. A lost one only adds latency, and `listen()` fires every channel once on (re)connect.
- **Time is the other trigger.** A consumer whose work falls due later (a briefing at 09:00, a retry backoff, an
  approval expiring) returns that time from its work function. `wakeable()` arms one timer for exactly that moment.
  When nothing is scheduled, nothing runs.
- **Reconciliation** (`RECONCILE_MS`, 60 s, in `wakeable()`): if no event or due time ran a consumer for a minute, it
  runs anyway. Its work is idempotent, so such a run usually finds nothing. Idle cost: about 30 table reads a minute
  across all consumers (the old polling cost 466).
- **Self-check:** at startup, worker, gateway and mcp-server each call `missingWakeupTriggers()` and log an error
  naming any missing trigger. Reconciliation keeps those consumers working meanwhile.
- **Shared LLM rate budget** (`packages/llm-provider/src/gate.ts`, state in Redis):
  - Every worker records Groq's rate-limit headers and 429 retry-afters.
  - Interactive calls (WhatsApp, API) wait only for a cooldown Groq imposed.
  - Background calls (scheduler and system runs, conversation summaries) leave `LLM_BACKGROUND_RESERVE` (30%) of
    the remaining minute untouched. They wait for its reset instead, so they cannot starve the owner.
  - If Redis is unreachable, calls go through.
  - With `GROQ_MODEL_FALLBACK` set (e.g. `openai/gpt-oss-20b`, plus its two prices), a call goes to the fallback
    model when the main model returns a 429, or while it is in a cooldown any worker saw. This skips the wait, because
    Groq limits are per model. The main model is tried again once its retry-after has passed. `model_usage` records
    which model answered, and the worker logs `main model rate-limited: using the fallback model`.
  - Only when a call starts changes. What the model is asked or decides does not.
- **BullMQ runs the work.** Tasks reach Redis through the transactional outbox (`outbox_events`, same transaction as
  the task). Interactive runs (WhatsApp, API) get priority `100`; briefings, LMS syncs and other background tasks
  get `0`.
- **Synchronous where latency matters.** The agent loop, model calls, MCP tool calls and their DB writes run inline
  inside one task. Events sit only at process boundaries.

## Domain events (`DOMAIN_EVENTS` in `packages/database/src/listen.ts`)

| Event                                                   | Row                                                                       | Channel                | Consumers                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| task.enqueued                                           | `outbox_events` insert                                                    | `alfred_outbox`        | worker: OutboxDispatcher -> BullMQ; Reaper re-arms                     |
| run.status_changed                                      | `agent_runs.status`                                                       | `alfred_runs`          | gateway: Settler (reply, failure); worker: approval expiry             |
| approval.requested                                      | `approvals` insert                                                        | `alfred_runs`          | gateway: Settler (asks the owner); worker: expiry timer                |
| notification.created                                    | `notifications` insert                                                    | `alfred_notifications` | gateway: NotificationDispatcher                                        |
| whatsapp.outbound_queued / \_settled                    | `channel_outbound` insert / `status`                                      | `alfred_outbound`      | gateway: outbox drains; mcp-server: send tool's wait                   |
| schedule.changed, integration.updated, settings.changed | automations, responsibilities, scheduled_emails, record_changes, settings | `alfred_schedule`      | worker: Scheduler, AcademicScheduler; mcp-server: ScheduledEmailSender |

Inside one process, events are plain calls. A webhook from WAHA hands the message to the inbox, and an enqueue
kicks the WhatsApp outbox directly.

## Due times (what a timer is armed for)

| Component               | Wakes at                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler               | earliest briefing `nextRunAt` / follow-up `nextFollowUpAt`                                                                            |
| AcademicScheduler       | next LMS sync slot (Moodle cannot push), reminder lead times, deadlines passing, briefing                                             |
| ScheduledEmailSender    | earliest `sendAt`; a send cut off by a crash, 5 min later                                                                             |
| NotificationDispatcher  | end of quiet hours / retry backoff (`availableAt`)                                                                                    |
| OutboxDispatcher        | retry backoff of an undelivered row                                                                                                   |
| WhatsApp inbox          | end of the typing pause / batch wait; a stuck message's timeout                                                                       |
| WhatsApp outbox         | pacing gap, per-minute budget, retry backoff; waits for the link event while it is down                                               |
| Approval expiry         | earliest `expiresAt`                                                                                                                  |
| Reaper (crash recovery) | the earliest moment a running task could miss its heartbeat or a queued one count as lost                                             |
| WAHA link               | after startup, only after a `session.status` webhook or a failed send. Re-checks every 10 s only while not yet working (QR, starting) |

## Rules for adding an event (e.g. Claude Code sessions)

1. Write the fact as a row in the same transaction as the change it describes. Give it an id, a correlation id and a
   status the consumer can claim.
2. Add a **row-level** trigger in a migration. On UPDATE, fire only `WHEN (OLD.x IS DISTINCT FROM NEW.x)`.
   Statement-level triggers fire even when an UPDATE matches no rows, so a consumer's own no-op housekeeping would
   wake it again forever. The benchmark caught exactly that: 96k transactions a minute.
3. Reuse a channel if its consumers are the same; otherwise add a `NOTIFY_*` constant and a `DOMAIN_EVENTS` entry.
4. Consumer: `wakeable(async () => { claim and handle; return nextDueAt(); })`, woken from `listen()` in that
   process's `main.ts`. Handling must be idempotent (claim, then act; dedupe key on anything sent).
5. A consumer must not write the rows that wake itself, unless that write is a real state change that ends the cycle
   (claimed -> done).
6. Side effects keep their existing rules: journaled before execution, never auto-retried, approvals unchanged.

## Failure handling (tested in `tests/integration/recovery.db.test.ts`, real Postgres)

| Failure                                                                                   | What happens                                                                                            |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| LISTEN connection killed                                                                  | reconnects after 5 s and replays a wake-up per channel, so a write made while disconnected is processed |
| Transaction rolls back (crash before commit)                                              | no NOTIFY, nothing processed (NOTIFY is delivered on commit only)                                       |
| Commit while the consumer's process is down                                               | processed when it starts (every consumer runs once on start)                                            |
| NOTIFY lost while running (no listener)                                                   | reconciliation processes it within a minute                                                             |
| Restart before a one-shot timer fired (follow-up, deferred notification, approval expiry) | the timer is rebuilt from the database and fires on time, not late, not twice                           |
| Gateway died after a run finished / mid-send / with buffered messages                     | reply sent, send retried (at least once), buffered batch acted on, all at startup                       |
| Two workers start together with overdue follow-ups and a briefing                         | each runs exactly once (claims and dedupe keys)                                                         |
| Two dispatchers on the same backlog                                                       | every notification and outbox event delivered exactly once (`SKIP LOCKED`)                              |
| A worker dies mid-task                                                                    | another worker requeues it at startup, or when the heartbeat goes stale (its timer, not the minute)     |

## The 2-second typing pause (`WHATSAPP_QUIET_MS`)

It is not redundant. It does two jobs:

- **Batching.** "hey" / "can you" / "move the bank thing to friday", sent seconds apart, become one request. Without
  the pause, the first message would get its own reply and its own model calls, and the real request would queue
  behind it as a second run.
- **Approval safety.** "yes" followed quickly by "wait no" is one batch, which is not a bare yes, so it fails closed.
  Without the pause, "yes" alone would approve before "wait no" arrives.

It is also now the largest fixed delay Alfred adds: about 2 s, against roughly 100 ms for everything else in the
harness. Whether 2 s is right depends on how you actually type. `GET /v1/diagnostics/latency` reports
`messageGaps.within1s/within2s/within4s` and `whatsappReplies.repliesFromBursts` from real traffic. If bursts are
rare, lower it (e.g. 1200). If many land between 2 and 4 s, raise it.

A better long-term replacement is event-driven: WhatsApp "typing…" presence through WAHA (`presence.update`). Alfred
would wait only while you are actually typing. That needs a check against real WhatsApp before it ships.

## Verify on production (real WhatsApp, real Groq)

The numbers below come from a local harness benchmark with a scripted model. They are **not** production latency.
To measure the real effect, compare a window before the deploy with one after it, on real traffic:

```bash
curl -s -H "authorization: Bearer $API_OWNER_TOKEN" \
  "https://<alfred>/v1/diagnostics/latency?from=2026-11-21T00:00:00Z&to=2026-11-28T00:00:00Z"   # before
curl -s -H "authorization: Bearer $API_OWNER_TOKEN" \
  "https://<alfred>/v1/diagnostics/latency?from=<deploy time>"                                   # after
```

It reports p50/p95 per reply stage (pause, queue, agent, delivery, total), notification delivery, and message gaps.
It returns no message text. `GET /v1/diagnostics/llm` adds model latency, retries and rate-limit headroom.

## Measured (`pnpm bench tests/bench/eda-latency.bench.ts`, local Docker, scripted model)

| Path (harness only, no model, typing pause and send pacing off) | Polling (a2133b8) p50 / p95 | Event-driven p50 / p95 |
| --------------------------------------------------------------- | --------------------------- | ---------------------- |
| Owner message -> reply sent                                     | 134 / 370 ms                | 92 / 177 ms            |
| Notification from another process -> on WhatsApp                | 4468 / 4782 ms              | 29 / 35 ms             |
| Another process queues a WhatsApp message -> sent               | 569 / 789 ms                | 22 / 26 ms             |
| Follow-up due -> reminder on WhatsApp (lateness)                | 13.1 / 13.6 s               | 49 / 55 ms             |
| Table reads per minute while idle (2.5 min window)              | 466                         | 30 (reconciliation)    |
