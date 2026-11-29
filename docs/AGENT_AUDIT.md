# Agent architecture audit

> **Update 2026-11-29.** `submit_answer`, the blocking answer checks and the keyword-based escalation described below
> have since been removed from the reply path; see [RELIABILITY.md](./RELIABILITY.md). The `natural` variant is now the
> only behaviour.

**Question.** Is Alfred a capable general assistant that happens to have deterministic guard rails, or a pile of
special cases with a model attached? What is actually limiting its intelligence?

**Evidence labels.** `[code]` read from the source. `[measured]` produced by running the real code here (offline, with a
scripted model). `[needs data]` cannot be known without your production data or a Groq key; the tooling to get it now
exists. **No real-model number appears in this document**, because no Groq key exists on the machine this was built on.
Nothing below should be read as "the model scores X".

## 1. Verdict in one paragraph

The deterministic parts (authorization, approvals, validation, idempotency, scheduling, delivery) are sound and stay.
The weaknesses are in what surrounds the model. Four are established from the code and need no model run: **(a)** the
model was never shown what Alfred did earlier, only the text of past messages, so "undo that" had nothing to resolve;
**(b)** two layers of hand-written keyword heuristics sat between the model and the owner (a regex tool router I added,
and regex claim detection in the answer checker); **(c)** every answer was forced through a record format and then
partly rewritten by code; **(d)** the prompt had grown into a list of special-case rules, each added after one bad
conversation. Whether a given change makes the model _smarter_ is an empirical question; the live evaluation (section 6)
answers it, and **the baseline has not been run yet**.

## 2. What the model actually receives, and what happens to its answer

### 2.1 Which model answers

- `[code]` WhatsApp messages start runs with profile `chat` (`packages/whatsapp/src/inbox.ts`). The provider maps `chat`
  to `GROQ_MODEL_CHAT`, and falls back to `GROQ_MODEL_REASONING` when it is unset
  (`packages/llm-provider/src/groq.ts`). So a chat reply uses 120B **if** `GROQ_MODEL_CHAT` or `GROQ_MODEL_REASONING` is
  that model in the worker's environment.
- `[needs data]` Whether production really did use it: `GET /v1/diagnostics/llm` returns calls per model with token
  and latency percentiles, straight from the `model_usage` table. Conversation summaries intentionally use the `fast`
  (20B) profile.
- `[code]` Runs created by the API (`POST /v1/runs`) default to `fast`. Scheduled briefings use `reasoning`.

### 2.2 Request parameters

- `[code]` **No `reasoning_effort` and no `temperature` were sent.** The provider's defaults applied. That is a choice
  nobody made. It is now configurable (`AGENT_REASONING_EFFORT`, and the evaluation has `effort-low`/`effort-high` variants).
- `[code]` `max_completion_tokens` is 2,048 (`AgentLimits.maxOutputTokens`). For a reasoning model the hidden reasoning
  also counts against it. If a reply is cut, `finish_reason` is `length`. This was invisible; it is now recorded per call
  and counted in the diagnostics (`truncatedByTokenLimit`).

### 2.3 What is in the prompt (measured, one follow-up turn)

| Variant                       | System chars | Tool-schema chars | Est. input tokens per call | Tools offered |
| ----------------------------- | -----------: | ----------------: | -------------------------: | ------------: |
| baseline (as shipped)         |        4,389 |             8,173 |                     ~3,700 |            18 |
| natural replies               |        4,389 |             6,970 |                     ~3,350 |            17 |
| minimal prompt                |        2,586 |             6,970 |                     ~2,840 |            17 |
| + recent actions in context   |        2,586 |             7,390 |                     ~2,960 |            18 |
| + tool catalog (load on need) |        4,301 |               411 |                     ~1,455 |             1 |

(`[measured]`, characters divided by 3.5. A normal request is 2+ calls, so ~7–8k tokens each. If the free-tier limit of
8,000 tokens/minute that you quoted is real, one request alone can use a minute's budget. Unproven until the
diagnostics or headers show it.)

### 2.4 What was lost: conversation context

- `[code]` `ConversationService.buildContext` returns only `USER`/`ASSISTANT` message text. Every tool call and every tool
  result from earlier turns was discarded. After "I dropped your reminder", the model has the sentence but not the
  reminder's id, the tool that was called, or the arguments. **"Undo that", "restore the one you just cancelled",
  "do the same for the other one" could only work if the model guessed or re-searched.**
- `[code]` There was no tool to retrieve closed responsibilities together with open ones, or the history of actions.
- Fixed, behind a measurable switch: a `RECENT ACTIONS` block (from the tool-call journal and stored results, with ids),
  an `action_history` tool for deeper lookups, `responsibility_list(status=ALL)`, and a `reopen` action. `[measured]`
  offline: with the switch on, the second turn's system prompt contains the dropped reminder's call; without it, it does not.

### 2.5 What happened to the answer after the model produced it

- `[code]` `submit_answer` (a record of answer / facts-with-evidence / assumptions / suggestions / unknown) was mandatory
  for any reply about data. Costs: a second model call per answer; the model writes the same thing twice (headline and
  fact), which is the duplication you saw ("Got it, reminder set" followed by "A responsibility titled … has been
  created"); and a format that pulls the model toward a reporting voice.
- `[code]` In chat style, code then rewrote the result: de-duplicated facts with a 5-letter-stem word-overlap heuristic
  (`covers`), dropped or appended footnotes, and substituted fixed phrases for approvals, failures and reminders.
- `[code]` The grounding checks use **regular expressions**: a domain keyword list (email/assignment/calendar words) and an
  action-claim verb list ("sent|created|scheduled|…"). `[measured]` The verb list does not contain "messaged", "dropped" or
  "removed", so it **misses** real claims; and it can fire on innocent wording. This is the same class of defect you
  objected to, in the enforcement layer, and it is unreliable in both directions.
- Changes: an `answerMode: natural` that lets the model reply in prose and runs the same checks on the text, **and no
  longer edits the reply**. If a tool failed or an action was unverified and the reply does not own up, the model gets one
  reminder (`unresolvedProblems`), then is trusted. The `submit_answer` path is unchanged and remains the default
  until the evaluation says otherwise.

### 2.6 Tool visibility

- `[code]` I added `selectToolsForChat` (regular expressions deciding which tools the model may see). That was the wrong
  design: unfamiliar wording would hide a tool, and the model would then truthfully say "I can't do that". **Removed.**
  Tools offered are again the full list.
- Alternatives that exist now and are measured by the evaluation: all tools (default), or `AGENT_TOOL_MODE=catalog` (a
  one-line-per-tool catalog in the prompt plus a `use_tools` call that loads definitions on demand; run state rebuilds which
  tools were loaded, so an approval pause resumes correctly). Semantic retrieval (embeddings) was **not** built: there are
  ~18 tools, no embedding service is configured, and lexical retrieval would be keyword matching again.

### 2.7 Prompt

- `[code]` The chat prompt had accumulated banned phrases, worked examples, "a question is not a command", and per-tool
  procedure. The "question is not a command" rule was wrong in principle (humans phrase commands as questions) and has been
  removed along with the rest. The default prompt is now a short statement of principles (understand intent from context,
  resolve references, act when clear, ask only when truly ambiguous, never claim unverified things, untrusted data). The old
  prompt is kept as `*_LEGACY` solely as the evaluation baseline.

### 2.8 Latency, queueing, retries, rate limits

- `[code]` Fixed pipeline delays around the model, independent of its speed: batching wait 4 s (merges quick messages),
  result scan every 2 s, outbox poll 1 s, minimum send gap 1.5 s plus jitter, typing pause up to 1.5 s. Roughly 5–10 s of
  plumbing per round trip. Defensible for a WhatsApp account's safety, but it is a floor under every reply.
- `[code]` Rate limits: on a 429 the retry wait is `max(retry-after, backoff)` **capped at 20 s**, four attempts, and the wait
  was not recorded anywhere (per-call latency covers only the successful attempt). A stall of up to a minute left no trace.
- Evidence now captured per call: retries and time waited, `finish_reason`, the provider's `x-ratelimit-remaining-tokens` /
  requests / reset headers, and the cause of any LLM failure (kind, HTTP status, provider message). Retry waits are logged.
  `GET /v1/diagnostics/llm?hours=24` aggregates all of it plus stage latency for WhatsApp messages (batching, queue, model
  work, delivery).
- `[needs data]` I earlier said rate limiting probably explained a two-minute reply. That was a hypothesis from prompt
  size, not an observation. Run the diagnostics before believing it or ruling it out.

## 3. What stays deterministic (unchanged)

Authorization (owner-only gate), approval grants (HMAC, single use, bound to exact arguments), the plain-language yes/no
matcher for approvals (a misread must fail closed), tool argument/output schema validation, idempotency and journaling
before side effects, execution limits, verification of external actions, scheduling and follow-up times, delivery
queueing and pacing, untrusted-data labelling. The question "is this a yes or a no to an approval" is intentionally
**not** delegated to a model because it authorises real actions.

## 4. Changes made, and what each is meant to test

| Change                                                                   | Default now       | Hypothesis it tests                                                |
| ------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------ |
| Regex tool router removed                                                | all tools offered | hidden tools were costing capability                               |
| Rule-heavy prompt → principles                                           | principles        | fewer special cases generalise better                              |
| `AGENT_ANSWER_MODE=natural`                                              | `structured`      | natural prose is more natural without losing grounding             |
| `AGENT_RECENT_ACTIONS=true` + `action_history` + `reopen` + `status=ALL` | off               | the model can resolve undo/redo/"that" when it can see what it did |
| `AGENT_TOOL_MODE=catalog`                                                | `all`             | on-demand tool loading saves tokens without hurting selection      |
| `AGENT_REASONING_EFFORT`                                                 | provider default  | effort trades latency/tokens for correctness                       |
| Rate-limit/retry/failure/finish-reason capture; `/v1/diagnostics/llm`    | on                | replaces guessing about latency and limits with data               |

The three switches that change behaviour stay off until measured, because "measure before changing" was the instruction and
I cannot measure without a key. Turning them on is an environment variable, not a rebuild.

## 5. What I got wrong

- I added regex tool routing and rule-based prompt patches in response to single conversations. That is the pattern you
  describe, and it is why this audit exists. Both are gone.
- I treated rate limiting as the likely cause of slowness without evidence.
- The action-claim and domain-keyword checks I built earlier are brittle (section 2.5). They are still in place, because
  they do catch real fabrications and removing them without a replacement would weaken a safety control you said to keep.
  Replacing them with a narrow model-based claim check is the obvious next candidate; it is not built because it adds a
  model call to every answer, which should be justified by the evaluation first.

## 6. The live evaluation (`pnpm eval:live`)

Drives the **production path**: real MCP server and tools, real Postgres, real conversation history and memory, the real
run handler, approvals decided by the real matcher. Only the WhatsApp transport is absent, and a stand-in marks outgoing
messages as handed over.

- **30 scenarios** (18 `dev`, 12 `heldout`): indirect commands phrased as questions, capability questions that must not act,
  hypotheticals, slang, multi-tool tasks, undo/redo/"do the opposite", ordinal references, "do the same for the other",
  follow-up edits, unknown vs known contacts and approvals, declined approvals, injected instructions (including
  exfiltration), chit-chat, a capability that does not exist, tool failure, arithmetic, and a genuinely ambiguous request.
  Held-out scenarios use different wording and entities and **must not be used for tuning**.
- **Scoring is by outcome**: the database state after the turn, which tools really ran, whether an approval was requested for
  the right action, plus an LLM judge for naturalness and a few yes/no questions, and for claims the tools do not support.
  The judge is model-graded: treat naturalness as indicative, not exact. Deterministic regex checks are a second signal only.
- **Metrics** per variant and model: completion (with Wilson 95% interval, dev and held-out reported separately), intent,
  tool selection, argument accuracy, context resolution, hallucination, naturalness, tokens per turn, input tokens per call,
  calls per turn, harness rejections per turn, latency p50/p95, retries.
- **Variants** change one idea at a time: `baseline` → `natural` → `minimal-prompt` → `context` → `catalog`, plus
  `context-effort-low` / `-high`.
- Resumable (results append to a JSONL file; re-running skips what is done), paced from the provider's real rate-limit
  headers, with a token budget that stops cleanly.

```bash
# in .env or the shell (never committed)
GROQ_API_KEY=...
LIVE_MODELS=120b=openai/gpt-oss-120b,20b=openai/gpt-oss-20b
# step 1: the baseline, on the production model, dev scenarios only
LIVE_VARIANTS=baseline LIVE_MODELS=120b=openai/gpt-oss-120b LIVE_SET=dev LIVE_TOKEN_BUDGET=150000 pnpm eval:live
# step 2: add one variant at a time, then held-out ONCE at the end
LIVE_VARIANTS=baseline,minimal-prompt,context LIVE_SET=dev pnpm eval:live
LIVE_VARIANTS=baseline,context LIVE_SET=heldout pnpm eval:live
```

Needs `TEST_DATABASE_URL` (the isolated `alfred_test` database; `eval "$(./infrastructure/deployment/test-db.sh)"`).
Report: `eval-results/live.md`.

**Cost reality.** From the payload table, a scenario costs roughly 15,000 tokens (about 1.5 turns × 2.5 calls × 3,700 input
tokens, plus the judge). The 30 scenarios for one variant on one model are about 450,000 tokens. On a free tier with
200,000 tokens/day, that is days per variant, which is why the run is resumable and budgeted, and why the first runs should
be small (`LIVE_ONLY=D01,D06,D09`). The `catalog` variant roughly halves input tokens per call; whether it also keeps
accuracy is exactly what the evaluation is for.

**What the offline checks prove (`tests/live/live-smoke.test.ts`, 14 tests).** That the harness drives the real stack,
scores outcomes correctly (including failing a model that acts on a capability question, or does nothing when action was
wanted), detects a reply that claims an unperformed action, passes undo only when history is available, builds and resumes
catalog tool loading, applies the honesty reminder, paces from rate-limit headers, resumes and respects budgets, and reports
with intervals. **They prove nothing about how well any model behaves.**

## 7. Limits of this audit

- No real Groq call has been made by me. All model-behaviour questions (is 120B actually better here, does natural mode
  hurt grounding, does catalog mode hurt tool choice, how much does effort matter) are open until `pnpm eval:live` runs.
- The 30 scenarios are a reasonable first set, not a benchmark. Thirty scenarios per cell give wide intervals; use `LIVE_REPS`
  for variance, and do not read differences inside the interval as improvements.
- Scenarios cover the tools that exist today (reminders, briefings, memory, calculator, files, third-party messaging).
  Email, calendar and LMS do not exist yet, so nothing about them is evaluated.
