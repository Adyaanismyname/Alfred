# Jev-assisted tool selection: report

2026-11-30. A decision model can pick the tools a message starts with, so the chat model needs neither the tool
catalog nor a routine discovery call.

## Verdict

**Built, off by default, and ready to try in shadow mode.** On 64 invented requests Jev found 70 of 73 needed tools
and picked nothing on all 12 that needed none. Simulating the workflow from those picks gives 24% fewer model calls
and 40% fewer input tokens than today. **No real chat model has run in the new mode**, so savings and task success are
not proven. Keep production on catalog mode with the conversation cache until the steps under
[Rollout](#17-rollout-on-dokploy) have produced numbers.

How each claim here was checked:

| Kind                                | What it covers                                                                                              | Status                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------- |
| Scripted tests                      | Adapter, policy, search, agent loop, fallback, diagnostics (fake model and selector; real Postgres and MCP) | Run                   |
| Simulated benchmark                 | Calls and tokens per architecture, local search quality                                                     | Run                   |
| Real selector                       | Jev picks, latency and reported billing on 64 invented requests                                             | Run once (2026-11-30) |
| Offline replay of production traces | Nothing                                                                                                     | Not done              |
| Real chat model                     | GPT-OSS task success, calls and tokens in the new mode                                                      | **Not done**          |

## 1. What Jev supports

A decision model: it scores typed questions about a `state` and returns values and probabilities. It writes no text,
so it cannot fill tool arguments or hold a conversation.

| Supports                                               | Does not support                        |
| ------------------------------------------------------ | --------------------------------------- |
| `noul`: probability that a yes/no question is true     | Generating text or tool arguments       |
| `choice`: one of up to 255 options, with probabilities | Picking several options in one `choice` |
| `score`: up to 10 ordered levels                       | A ranking or tool-calling API           |
| Many questions per request, evaluated in parallel      | `box` on 1.13 (images, 1.14 only)       |

**Multi-tool selection** therefore uses one `noul` per tool, all in one request.

## 2. API contract and limits

Sources: [OpenCode models](https://opencode.ai/docs/console/models/),
[OpenCode inference](https://opencode.ai/docs/console/api/inference/),
[System One API](https://docs.typesafe.ai/api/system-one), [errors](https://docs.typesafe.ai/api/errors),
[weaknesses](https://docs.typesafe.ai/model-jaggedness). Read 2026-11-30.

| Item                                                     | Documented                                                                     | Seen in calls (2026-11-30)                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------- |
| Endpoint, bearer key, model id                           | Yes                                                                            | 64 of 64 answered by `jev-1.13-free`           |
| `noul` request and reply (`{"type":"noul","noul":0.98}`) | Yes (TypeSafe)                                                                 | A valid score for every question               |
| Questions per request                                    | No maximum stated                                                              | 55 accepted                                    |
| Context                                                  | TypeSafe: 64k tokens a request, 32k per question. OpenCode: not stated         | About 3,600 input and 1,000 output tokens each |
| Rate limits                                              | Not stated by OpenCode. TypeSafe: per organisation, 429; 529 when overloaded   | None hit, one request after another, 1 s apart |
| Latency                                                  | Not stated. TypeSafe's tool-gate example: medians 0.06 and 0.12 s              | p50 0.76 s, p95 1.52 s, slowest 3.23 s         |
| Free tier                                                | "Available for a limited time"; no end date or usage limit stated              | Every reply: cost 0, billing source `free`     |
| Calibration                                              | Claimed by TypeSafe, no metric. `confidence` describes spread, not correctness | Not measured                                   |

TypeSafe's listed weaknesses: literal reading, numbers and dates, indirection, accuracy falling with irrelevant detail
in the state, and state text that argues for an answer.

### Published evaluations

Third parties' own figures, not reproduced here. None tests this design (one `noul` per tool over a registry).

- [Paired evaluation, arXiv 2610.02267](https://arxiv.org/abs/2610.02267) (jev-1.13.0, single-tool `choice`, up to 50
  candidates): at least 98.8% with random distractors; 84.5% with the closest distractors; in one test it asked for a
  tool when none was needed 40% of the time; p50 latency 83 to 325 ms depending on the client.
- [baibizhe/jev-decision-benchmarks](https://github.com/baibizhe/jev-decision-benchmarks): on MetaTool, the exact tool
  set was right 81% ("at most two") and 88% ("exactly two"); correct abstention 87 to 89% on two sets, but a tool call
  on 76% of no-tool items in When2Call.
- [will-rice/jev-tool-calling](https://github.com/will-rice/jev-tool-calling) (BFCL): declines 90% of requests no
  function fits; several calls from one request right about 40% of the time; p95 0.67 s.

## 3. Multi-tool examples

Real Jev scores from the 2026-11-30 run (all in `eval-results/selector.json`). A tool passes at 0.5; at most 8 tools
and 1,500 tokens are then offered.

| Request                                                              | Needed tools (score)                                                                       | Others at 0.5 or more   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------- |
| "summarise the latest mail from the devops team"                     | search 0.85 or unread 0.76; read message 0.89 or thread 0.88                               | none                    |
| "look at the announcement about the quiz and add it to my reminders" | `lms_announcements` 0.91, `responsibility_add` 0.90                                        | 12, trimmed by the caps |
| "find the assignment my professor emailed me and send me its pdf"    | search 0.89, list attachments 0.81, get attachments 0.89; **`artifact_send` 0.45, missed** | 7                       |
| "check my deadlines and remind me a day before the earliest"         | `lms_deadlines` 0.96; **`responsibility_add` 0.24, missed**                                | 9                       |

The third miss: for "which gh command shows workflow logs?" the command-line help tools scored 0.48 and 0.47, so
nothing was picked. Among requests needing no tool the highest score was 0.46, close to the threshold.

## 4. Alfred's architecture, audited

The description in the brief is accurate, with these additions:

- 56 tools; the catalog lists 55 (one line each). The calculator is always offered.
- A **conversation tool cache** (1,200 tokens) offers recently used definitions at once, so many follow-ups already
  skip discovery.
- A call to an unloaded tool loads it; Groq rejects such a call (400), and the loop then loads it and retries.
- Every request also carries up to 3,000 characters of history, 2,400 of recent actions and 600 of ids.
- Approvals answered by chat are decided by code and resume the stored run: no model, and no selector call.
- Some descriptions name companion tools (`cli_execute` names `cli_read_output`). If the companion was not offered,
  calling it costs one step. True in both modes.

## 5. Overhead today

**Measured** locally (real prompt and definitions, four characters to a token):

| Part                                 | Tokens                                  |
| ------------------------------------ | --------------------------------------- |
| Base instructions and chat style     | about 710                               |
| Tool catalog                         | 1,517                                   |
| Note that replaces it / `find_tools` | 135 / 120                               |
| `use_tools` / calculator             | 98 / 186                                |
| All 56 definitions                   | 8,077 (more than Groq's 8,000 a minute) |
| Selector request                     | 3,623 in, 1,024 out (measured, Jev)     |

**Measured** in production (owner-run diagnostics, 2026-11-30): calls of about 4,800 to 7,700 input tokens; over 24
hours 2.7 model calls and 0.8 tool calls per successful run, and three Groq rejections for an unloaded tool
(`util_calculate`, fixed since); about 15% of Groq 120B input cached that day.

**Not yet measured:** how often discovery happens, what it costs in tokens, neurons and waiting, repeats across turns,
and how often the cache avoids it. This query reports all of those from records production already has; run it on the
server before changing anything:

```bash
ssh YOUR_SERVER 'docker exec -i alfred-alfred-ohtsas-postgres-1 sh -c "psql -U \$POSTGRES_USER -d \$POSTGRES_DB"' < scripts/tool-baseline.sql
```

Replace `YOUR_SERVER`, and check the container name with `docker ps` on it.

## 6. Before and after

```
TODAY (catalog)                                  WITH THE SELECTOR
message                                          message
  -> context                                       -> context ------------------> Jev: one yes/no per tool
  -> GPT-OSS: catalog + use_tools                  -> pick (threshold, count, token budget) <---'
  -> use_tools(names)          [extra call]        -> GPT-OSS: picked definitions + find_tools
  -> GPT-OSS: loaded definitions                   -> tool calls
  -> tool calls                                    -> GPT-OSS: answer
  -> GPT-OSS: answer                                  (missed one: find_tools, one extra call)
                                                   Jev failed: the left-hand path
```

## 7. Implementation

| Piece                                                                            | Where                                                       |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `ToolSelector` interface, picking policy, `find_tools` search, selection context | `packages/agent-core/src/selector.ts`                       |
| `selected` tool mode, `tools.loaded` events                                      | `packages/agent-core/src/loop.ts`                           |
| Jev adapter and free-only checks (the only Jev-specific file)                    | `apps/agent-worker/src/jev.ts`                              |
| Asking once per run, storing the choice, fallback                                | `packages/task-engine/src/agent/selection.ts`, `handler.ts` |
| Column `agent_runs.toolSelection`                                                | migration `20261203100000_run_tool_selection`               |

A run in this mode:

1. Builds a short context: latest message (800 characters), up to four earlier turns (200 each), recently used tool
   names.
2. Sends one request with a `noul` question for every tool not always offered, made from its name and the first
   sentence of its description. New tools are covered without any new rule.
3. Picks scores at or above the threshold, best first, within a count and a token budget. None is a normal answer.
4. Offers those, the cached definitions, the calculator and `find_tools`; a short note replaces the catalog.
5. `find_tools` takes a plain description and offers the five best matches (BM25 over names, descriptions and
   parameter names; no model call).

A local model can replace Jev by implementing `ToolSelector.selectTools`.

## 8. Selection strategy

| Question      | Choice                                           | Why                                                                        |
| ------------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| Question type | `noul` per tool                                  | `choice` picks one; requests need none or several                          |
| Hierarchy     | None                                             | One request covers the registry; add stages only if measurements demand it |
| Policy        | Threshold, then at most 8 tools and 1,500 tokens | A threshold can pick nothing; the budget bounds the cost                   |
| Follow-ups    | Fresh selection **plus** the cache               | A miss on "send it" is covered by what was just used                       |
| Discovery     | Local search by description                      | Exact names are unknowable without a catalog; no extra model call          |

`pnpm eval:selector` compares thresholds, top-k, budgets and an adaptive cut on the same scores. On the first run:

- **Threshold 0.5 stays.** Dev: 42 of 44 needed tools, quiet 9 of 9. Held out: 28 of 29, quiet 3 of 3. At 0.35 dev
  finds one tool more but picks one on a no-tool request, and spends slightly more tokens.
- **Top-k alone is worse:** it never picks nothing.
- **The cache changed almost nothing** in the simulation once the selector was this accurate. It stays as cover for
  follow-ups.
- **Timeout raised from 1.5 to 2.5 s:** 4 of 64 replies took over 1.5 s, 2 over 2.5 s. Timed from the owner's Mac;
  the server may differ.
- 8 tools and 1,500 tokens are still starting guesses.

## 9. Comparison

`pnpm bench tests/bench/tool-selection.bench.ts`, 64 synthetic requests (22 held out). **Simulated:** 1,800 tokens of
history and memory, one model call per tool step, one discovery call finding all that is missing. D and F assume a
selector that is never wrong, so they are **upper bounds, not results for Jev**.

| Architecture              | Model calls | Input tokens | 120B input neurons | Needed tools picked | Precision | Quiet on no-tool |
| ------------------------- | ----------- | ------------ | ------------------ | ------------------- | --------- | ---------------- |
| A all definitions         | 139         | 1,484,610    | 47,237             |                     |           |                  |
| B catalog                 | 193         | 897,334      | 28,551             |                     |           |                  |
| C catalog + cache (today) | 189         | 882,841      | 28,090             |                     |           |                  |
| D selector, perfect       | 141         | 465,766      | 14,820             | 100%                | 100%      | 12/12            |
| F perfect + cache         | 141         | 468,455      | 14,905             | 100%                | 100%      | 12/12            |
| E local search, top 3     | 168         | 609,966      | 19,408             | 47%                 | 22%       | 3/12             |
| E top 5                   | 161         | 619,920      | 19,725             | 60%                 | 18%       | 3/12             |
| E top 8                   | 157         | 658,087      | 20,939             | 71%                 | 15%       | 3/12             |

- **A** is not viable: a request that size exceeds Groq's per-minute limit.
- **E** (rank tools against the message itself) saves tokens even while missing 40% of needed tools, mostly by dropping
  the catalog. It is **not** shipped: it is the keyword routing this project rules out, and held-out recall was 52% at
  top 5 with no quiet no-tool request. It shows that part of the saving needs no selector accuracy.
- `find_tools` returned 63 of 73 needed tools in its top five, on queries written by hand for this check.

### With Jev's real picks

Same simulation, selector scores from the 2026-11-30 run, threshold 0.5. **Picks are measured; calls, tokens and
neurons are simulated.**

| Half     | Architecture | Model calls | Input tokens | 120B input neurons | Needed tools picked | Precision | Quiet on no-tool |
| -------- | ------------ | ----------- | ------------ | ------------------ | ------------------- | --------- | ---------------- |
| dev      | C (today)    | 120         | 556,667      | 17,712             |                     |           |                  |
| dev      | D Jev        | 90          | 333,497      | 10,611             | 95%                 | 30%       | 9/9              |
| held out | C (today)    | 69          | 326,174      | 10,378             |                     |           |                  |
| held out | D Jev        | 54          | 199,219      | 6,339              | 97%                 | 42%       | 3/3              |
| both     | C (today)    | 189         | 882,841      | 28,090             |                     |           |                  |
| both     | D Jev        | 144         | 532,716      | 16,950             | 96% (70/73)         |           | 12/12            |

It picks about 2.4 unneeded tools per request; their tokens are included.

## 10 to 13. Real savings, latency and task success

**First paired run (2026-11-30, incomplete).** GPT-OSS 120B at Groq, one repetition. Only three of the five scenarios
finished for both: the others were cut off by waits on Groq's limits (a harness fault, since fixed; they run again on
the next `pnpm eval:compare`).

| Over chat, email and LMS slides (4 turns) | catalog + cache | Jev + cache    |
| ----------------------------------------- | --------------- | -------------- |
| Correct, read by hand                     | 3/3             | 3/3            |
| Model calls                               | 11              | 10             |
| Input / output tokens                     | 24,058 / 1,144  | 21,081 / 1,075 |
| Cached input tokens                       | 2,304           | 3,584          |
| 120B neurons (calculated)                 | 843             | 744            |
| Discovery calls / provider rejections     | 3 / 0           | 0 / 0          |
| Turn time without evaluation pacing       | 13 s            | 18 s           |

- **9% fewer calls and 12% fewer input tokens, short of the simulated 24% and 40%.** Chat saved 24% of input, email
  39%; the LMS case spent 10% **more**: offered eight tools, the model made an extra course lookup and search.
- Jev: 6 of 6 selections answered free, none failed, 0.47 to 1.16 s; each turn was offered what it needed.
- The automatic score for Jev's LMS case says fail: its figure check rejected "0.5 KB" for a 479-byte file. The check
  is evaluation-only and was left unchanged.
- Delegation finished only with Jev (correct); email plus LMS finished with neither. No conclusion from either.

**Chat model beyond this run: not measured.** To compare real chat models on the live scenarios (synthetic data; spends the same free allowance as
production, capped by `LIVE_TOKEN_BUDGET`):

```bash
eval "$(./infrastructure/deployment/test-db.sh)"
```

```bash
GROQ_API_KEY=... OPENCODE_API_KEY=... TOOL_SELECTOR_MODEL=jev-1.13-free LIVE_MODELS=120b=openai/gpt-oss-120b LIVE_VARIANTS=catalog-cache,jev,jev-cache pnpm eval:live
```

A turn whose selection failed prints a warning: it ran as catalog. The report gives task success, calls, tokens,
discovery steps and latency per variant.

**Small paired comparison** (`pnpm eval:compare`, same two keys, test database as above): `catalog-cache` against
`jev-cache` on GPT-OSS 120B at Groq, one repetition of five synthetic scenarios (chat, email, LMS slides then "send
it", Claude Code delegation, email plus LMS). Nothing real is read or sent. No judge model. Results and an efficiency
table go to `eval-results/compare.md`; re-running continues where it stopped. Deploy only if `jev-cache` passes every
scenario `catalog-cache` passes, spends clearly fewer calls and input tokens, and shows no non-free selector reply.
The adapter's timeout, HTTP error and charge paths fall back to the catalog in `agent-run.db.test.ts` (fake network).

**Prompt caching.** [Groq](https://console.groq.com/docs/prompt-caching) caches exact prefixes, which include tool
definitions; cached tokens do not count toward rate limits. Offering different tools per message breaks that shared
prefix more often than a fixed catalog, so real savings may be smaller than the token counts suggest. Compare
`cachedIn` in diagnostics before and after.

## 14. Failure behaviour

| Event                                                      | Result                                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Timeout, HTTP error, invalid reply or a missing score      | This run is built as `AGENT_TOOL_MODE` says. No retry                                                   |
| Three failures in a row                                    | Not asked for 1 minute, doubling to 15                                                                  |
| Daily limit (default 500 requests, per worker since start) | Catalog until the next UTC day                                                                          |
| Reply shows a cost, non-`free` billing or another model    | Switched off, **also after restarts**, until `TOOL_SELECTOR_ACKNOWLEDGED` is set later than the warning |
| Redis or database trouble while selecting                  | Run carries on without a selection                                                                      |

Selected mode adds the selector's latency before the first model call (in parallel with loading context). Shadow mode
is never waited for.

### Stopping a charge before it happens

Checking a reply cannot undo a charge. In the [OpenCode Console](https://opencode.ai/docs/console/budgets/):

1. Use a **service account key** only for Alfred.
2. Set a **$0 budget** on it: paid requests then fail with 429; free models do not count toward budgets.
3. **Add no credits** and no auto-recharge rule: a paid request without balance fails with 402
   ([billing](https://opencode.ai/docs/console/billing/)).

There is no budget by default, and no documented "free models only" switch. What happens when the free period ends is
not stated; the adapter only accepts a model id ending in `-free`.

## 15. Privacy and security

- **Sent:** the clipped latest message and earlier turns (these can quote Alfred's own replies, which may summarise
  private mail or coursework), recently used tool names, and tool descriptions. **Never sent:** tool results,
  documents, memories, the system prompt, arguments. Token-shaped strings are replaced, which cannot catch every
  secret.
- **Retention:** OpenCode states zero retention and no training for its providers, with exceptions that do not include
  Jev and no Jev-specific sentence. TypeSafe does not train on inputs, states **no retention period**, hosts in the
  United States and offers zero retention to enterprise customers only. Assume both may keep what is sent.
- Needs `TOOL_SELECTOR_ALLOW_PRIVATE_DATA=true`.
- A score only decides what is offered. Names are matched against the registry; validation, approvals, recipients,
  idempotency, verification and receipts are unchanged.

## 16. Settings

| Setting                                                     | Default                   | In the brief                   |
| ----------------------------------------------------------- | ------------------------- | ------------------------------ |
| `TOOL_SELECTOR`                                             | `off` (`shadow`, `on`)    | `catalog`, `jev-shadow`, `jev` |
| `TOOL_SELECTOR_ALLOW_PRIVATE_DATA`                          | `false`                   |                                |
| `OPENCODE_API_KEY`                                          |                           | same                           |
| `TOOL_SELECTOR_MODEL`                                       | none; use `jev-1.13-free` | `JEV_MODEL`                    |
| `TOOL_SELECTOR_TIMEOUT_MS`                                  | 2500                      | `JEV_TIMEOUT_MS`               |
| `TOOL_SELECTOR_DAILY_REQUESTS`                              | 500                       | bounded sampling               |
| `TOOL_SELECTOR_THRESHOLD` / `_BUDGET_TOKENS` / `_MAX_TOOLS` | 0.5 / 1500 / 8            |                                |
| `TOOL_SELECTOR_ACKNOWLEDGED`                                |                           | after a billing warning        |
| `TOOL_SELECTOR_URL`                                         | the OpenCode endpoint     |                                |

Free-only is not a setting: it is always enforced.

## 17. Rollout on Dokploy

1. **Baseline first:** run `scripts/tool-baseline.sql` (section 5) and keep the output.
2. **Synthetic evaluation** (run once on 2026-11-30; repeat after changing tools), from your own machine, invented
   requests only:

   ```bash
   read -rs "OPENCODE_API_KEY?OpenCode API key: " && echo
   ```

   ```bash
   OPENCODE_API_KEY="$OPENCODE_API_KEY" TOOL_SELECTOR_MODEL=jev-1.13-free pnpm eval:selector
   ```

   Choose on the dev half of `eval-results/selector.md`, confirm on the held-out half.

3. **Deploy** (the `migrate` service applies the migration). Nothing changes while `TOOL_SELECTOR` is unset.
4. **Shadow**, after setting the spending controls above. Keep `AGENT_TOOL_MODE=catalog`:

   ```
   TOOL_SELECTOR=shadow
   TOOL_SELECTOR_ALLOW_PRIVATE_DATA=true
   OPENCODE_API_KEY=
   TOOL_SELECTOR_MODEL=jev-1.13-free
   ```

5. Read `GET /v1/diagnostics/llm`: `toolSelector` (failures, latency, picks, billing, and `calledAndPicked` of
   `called`), `toolDiscovery`, `toolModes`.
6. Run the real-model comparison (section 10).
7. **On** (`TOOL_SELECTOR=on`) only if: needed tools are nearly always picked, task success is not worse, and p95
   selector latency is acceptable to you. Compare `toolModes` rows: they are measured per run.
8. **Roll back:** `TOOL_SELECTOR=off` and redeploy.

## 18. Limitations

- The threshold rests on one run over invented requests; calibration on Alfred's real ones is unknown.
- Shadow `calledAndPicked` compares picks with tools the model called, which is not proof that others were irrelevant,
  and it includes calls to cached tools.
- The dataset is small and written by the same author as the selector code, so likely easier than real chat.
- The daily limit and failure pause live in one worker's memory.
- Question wording, `choice` ranking and a two-stage rerank were not compared; local embeddings were not tried.
- Skipping the selector for some messages was not tried (that needs a rule about content); measure latency first.

## 19. Could not be verified

Jev's limits, its latency from the server, picks on real messages, real GPT-OSS behaviour without the catalog (including
whether `find_tools` recovers a miss), actual token and neuron savings, the effect on Groq caching, the free period's length,
and either provider's retention of Alfred's requests.
