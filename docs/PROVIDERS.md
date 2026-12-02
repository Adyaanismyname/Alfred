# Inference providers and capacity routing

**GPT-OSS-120B and 20B on Groq and Cloudflare Workers AI.** Each model call (not each run) is routed on its own, to
the first of these that has room:

1. **Groq 120B.**
2. **Groq 20B** (`GROQ_MODEL_FALLBACK`): as soon as the 120B would need noticeably longer. Groq limits each model
   separately.
3. **Cloudflare 120B**: while today's Cloudflare spend is within `CLOUDFLARE_LARGE_MODEL_SHARE` (half) of the budget.
4. **Cloudflare 20B** (`CLOUDFLARE_MODEL_SMALL`): for the rest of the allowance; it costs about 55% as many neurons.
5. **The backup Cloudflare account**, if set: its 120B, then its 20B, when the routes above cannot take the call.

The two second models are optional; without them the order is Groq, then Cloudflare. It is arithmetic only: no model
decides, and no message text is looked at.

**Status:** built and tested with fakes, real Postgres and real Redis, and a simulated benchmark. **The routing has not
been run against the real providers.**

## Entrim (optional, paid)

`openai/gpt-oss-120b` through [Entrim's OpenAI-compatible API](https://docs.entrim.ai/model-api/). Name `entrim` in
`LLM_PROVIDER_PRIMARY` to use it first, or in the fallbacks. It is used only with `ENTRIM_ENABLED=true`,
`ENTRIM_ALLOW_PRIVATE_DATA=true` and `LLM_FREE_ONLY=false`.

- **Price** (their [pricing page](https://entrim.ai/pricing/), read 2026-12-01): $0.029 input, $0.01 cached input,
  $0.13 output per million tokens. A call of 6,400 input and 250 output tokens is about $0.00022. Alfred's estimate
  charges cached input at the full rate. Their free credits have conditions
  ([terms](https://entrim.ai/terms-of-service/), section 7).
- **Cap.** Alfred tracks no daily allowance for it: set a spending limit in the Entrim dashboard.
- **Data** (their terms, section 9, last updated 2026-11-25): operator E3M d.o.o., Slovenia. Prompts and replies are
  not logged or used for training, but the KV cache derived from them may sit on the server's disk for up to 7 days.
  Zero Data Retention is available on written request. These are their statements, not checked.
- **Availability.** On 2026-12-01 their public `/v1/models` list did **not** include `openai/gpt-oss-120b`, though
  the pricing and model pages did. Check with your key before relying on it.
- **Failures.** As for the others. An unavailable model, or an answer about credits or a spending limit, passes the
  call to the next provider. The status Entrim uses for credits is not documented, so that handling is a guess.
- **Check it** with your key, on invented data: `ENTRIM_API_KEY=... ENTRIM_MODEL=openai/gpt-oss-120b pnpm eval:providers`.
  **Not yet run against the real endpoint.**

```
LLM_PROVIDER_PRIMARY=entrim
LLM_PROVIDER_FALLBACKS=groq,cloudflare
LLM_FREE_ONLY=false
ENTRIM_ENABLED=true
ENTRIM_ALLOW_PRIVATE_DATA=true
ENTRIM_API_KEY=
ENTRIM_MODEL=openai/gpt-oss-120b
ENTRIM_PRICE_INPUT_PER_MTOK=0.029
ENTRIM_PRICE_OUTPUT_PER_MTOK=0.13
```

`LLM_FREE_ONLY=false` also lifts the 10,000 limit on `CLOUDFLARE_DAILY_NEURON_BUDGET`: leave that at 9000.

**Without Groq, on another Entrim model** (e.g. to spend the $10 free credits). The model is only a name in
`ENTRIM_MODEL`; the one in Alfred's tests is GPT-OSS, so run `pnpm eval:providers` before trusting another. Entrim's
model library (read 2026-12-02) tags tool calling for GLM 5.3 ($0.50 / $2.00 per 1M) and DeepSeek V4.1 Flash
($0.20 / $0.60), not for GLM 5.3 Flash, Qwen 3.8 27B or Gemma 4 31B. Groq stays out of the chain by leaving it out of
the two `LLM_PROVIDER_*` lists (`GROQ_API_KEY` and `GROQ_MODEL_*` must still be set; they are unused).

```
LLM_PROVIDER_PRIMARY=entrim
LLM_PROVIDER_FALLBACKS=cloudflare
ENTRIM_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-1017   # the id your key lists in GET /v1/models
ENTRIM_PRICE_INPUT_PER_MTOK=0.20
ENTRIM_PRICE_OUTPUT_PER_MTOK=0.60
```

**Voice notes through Cloudflare** instead of Groq: `CLOUDFLARE_STT_MODEL` (a Whisper model taking
`{ audio: <base64> }`, e.g. `@cf/openai/whisper-large-v3-turbo`, about 47 neurons per audio minute) with
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ALLOW_PRIVATE_DATA=true` on the gateway. When set it
replaces Groq's media entirely, so voice replies and image descriptions are off. Those neurons are not counted in
`CLOUDFLARE_DAILY_NEURON_BUDGET`. Not run against the real endpoint; the original `@cf/openai/whisper` takes a byte
array, not base64, and is not supported.

## How a call is routed

1. **Estimate** each route's cost: the whole serialized request (system prompt, history, tool calls and results, tool
   schemas) in UTF-8 bytes divided by a measured bytes-per-token ratio (3.5 to start), plus the expected reply (a
   moving average of real replies, 400 to start, never above the request's limit).
2. **Capacity.** Groq: four continuously refilling budgets per model (requests and tokens, per minute and per day) kept
   in Redis. Per-minute tokens and daily requests are overwritten by Groq's response headers, less the calls still in
   flight; Groq sends no header for the other two, so those are Alfred's own count. Cloudflare: one daily neuron budget
   for the account, shared by its models.
3. **Choose.** Routes are preferred in the order above. Waiting `w` for a route is accepted while
   `w + its latency <= the best later route's wait + latency + LLM_ROUTING_PREFER_PRIMARY_MS` (latencies are moving
   averages of real calls). A background call waits for an earlier route up to
   `LLM_ROUTING_BACKGROUND_MAX_WAIT_MS`, keeping the later ones for you.
4. **Book** the capacity atomically before sending, so concurrent calls cannot spend the same tokens. If another call
   got there first, the next route takes it. An interactive call may book ahead and queue; a background call never
   does, and leaves `LLM_BACKGROUND_RESERVE` (30%) of every budget and of the neurons untouched.
5. **Settle** from the response: real usage replaces the estimate. Cached input is credited only when the provider
   reports it, never predicted. A refused call is given back; after a timeout or broken connection the booking stands.

| Why a route is passed over                                | What happens                                           |
| --------------------------------------------------------- | ------------------------------------------------------ |
| Its wait beats the allowance above                        | next provider, at once                                 |
| Input clearly over a minute's tokens (or the set maximum) | next provider                                          |
| 429                                                       | next provider; left alone until retry-after (max 1 h)  |
| 5xx, timeout, connection, auth                            | next provider; breaker 15 s, doubling to 5 min         |
| Empty reply, or a tool call without a name or JSON object | next provider (a failed inference); no breaker         |
| Request too large (413)                                   | next provider                                          |
| Other rejected request on either Groq model               | not switched: the agent loop tells the model to fix it |
| Alfred's own daily budget (or the model's share) is spent | skipped until 00:00 UTC                                |
| Cloudflare says the allowance is used up (3036, 4006)     | skipped; one request tries again later (below)         |
| Cloudflare out of capacity (3040)                         | next provider; that model is left alone for 15 s       |
| A later provider fails while an earlier one is only busy  | the earlier one is waited for, within the same limit   |

If no provider can take the call within `LLM_ROUTING_MAX_WAIT_MS` (20 s; `LLM_ROUTING_MID_TASK_MAX_WAIT_MS`, 40 s,
once the task has used tools), the call is refused at once: a chat message
gets the "Nothing's broken" reply and background runs are retried later.

Only the inference call is repeated. The whole conversation travels with every request, so a run can change provider
midway; tool execution, approvals and the journal are untouched. Tool-call ids that repeat are renamed. Nothing
switches after text has been streamed.

Between models and providers, each request carries the same messages, tool calls, results and loaded tool definitions
in the same wire format. A change the run already made (same tool, same arguments) is refused if asked for again, also
after an approval pause. The models' private reasoning is not carried from one call to the next, on any route.

The code: `gate.ts` (estimate and capacity), `failover.ts` (router), `quota.ts` (neurons), `openai.ts` and
`cloudflare.ts` in `packages/llm-provider`; Redis state in `packages/task-engine/src/rate-store.ts`; wiring in
`apps/agent-worker/src/llm.ts`.

## Settings

| Variable                                 | Default                   | Meaning                                                                           |
| ---------------------------------------- | ------------------------- | --------------------------------------------------------------------------------- |
| `LLM_ROUTING_PREFER_PRIMARY_MS`          | 2000                      | Extra delay worth accepting to stay on Groq. Higher saves neurons, slows replies. |
| `LLM_ROUTING_MAX_WAIT_MS`                | 20000                     | Longest a chat call waits                                                         |
| `LLM_ROUTING_MID_TASK_MAX_WAIT_MS`       | 40000                     | Longest a chat call waits once its task has used tools                            |
| `LLM_ROUTING_BACKGROUND_MAX_WAIT_MS`     | 60000                     | Longest a background call waits for Groq (holds a worker slot)                    |
| `LLM_ROUTING_EXPECTED_OUTPUT_TOKENS`     | 400                       | Reply size until measured                                                         |
| `GROQ_LIMIT_RPM` / `RPD` / `TPM` / `TPD` | 30 / 1000 / 8000 / 200000 | Check [your limits](https://console.groq.com/settings/limits)                     |
| `GROQ_MAX_REQUEST_TOKENS`                | unset                     | Send larger requests to Cloudflare                                                |
| `GROQ_EXPECTED_LATENCY_MS`               | 1000                      | Until measured                                                                    |
| `CLOUDFLARE_EXPECTED_LATENCY_MS`         | 4000                      | Until measured                                                                    |
| `CLOUDFLARE_DAILY_NEURON_BUDGET`         | 9000                      | Never above 10000 in free-only mode                                               |
| `CLOUDFLARE_LARGE_MODEL_SHARE`           | 0.5                       | Budget share the 120B may use when a second model is set. Lower = more calls.     |

`LLM_PROVIDER_TOOLS` is ignored (a startup warning says so).

## Privacy

Every request carries your chat history, confirmed memories and whatever tools returned (mail, LMS, GitHub). There is
no reliably "non-private" request, so Cloudflare receives **nothing** unless `CLOUDFLARE_ALLOW_PRIVATE_DATA=true`.
`CLOUDFLARE_ENABLED=true` alone only logs a warning. The token is given to `agent-worker` only.

## Staying free

- Cloudflare's free allowance is 10,000 neurons per account per day, reset at 00:00 UTC
  ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), read 2026-11-29).
- **Use an account on the Workers Free plan.** There, usage past the allowance fails. On Workers Paid it is billed,
  and no documented API tells Alfred which plan you are on.
- Alfred reserves each call's worst case in Redis before sending it and refuses calls beyond
  `CLOUDFLARE_DAILY_NEURON_BUDGET`. If Redis is unreachable, Cloudflare is not called. Background work may use
  only 70% (`LLM_BACKGROUND_RESERVE`).
- **The reset is not always what is documented.** Cloudflare has answered "used up" (4006, listed nowhere; the
  documented code is 3036) while its dashboard showed 2,140 of 10,000 for the day and 11,030 for the last 24 hours (seen
  here 2026-11-30; others report it in
  [cloudflare-docs#34137](https://github.com/cloudflare/cloudflare-docs/issues/34137), open and unanswered). A rolling
  window would explain it; that is **not confirmed**, so Alfred assumes neither.
- **After such a refusal** both models are skipped and one real request is let through after 15 minutes, then after 30,
  then hourly, until one succeeds. It is only sent when routing would use Cloudflare anyway, a refused one is not
  counted as spent, and midnight does not clear the block. No extra model call is made.
- `LLM_FREE_ONLY=true` refuses a budget above 10,000. It cannot control your Groq plan: on a paid Groq plan, Groq
  bills as usual.
- **Capacity, as arithmetic**, for a call of 6,400 input and 250 output tokens (the 2026-11-29 production average):
  about 220 neurons on the Cloudflare 120B or 125 on the 20B, so a 9,000 budget split in half is **about 55 a day**.
  Groq's 200,000 daily tokens are about 30 calls per model, **about 60** with both, at most one a minute per model.
  Requests above Groq's 8,000 tokens a minute can only go to Cloudflare. Smaller prompts are the only way to get more
  for free.

## A backup Cloudflare account

Set `CLOUDFLARE_BACKUP_ACCOUNT_ID` and `CLOUDFLARE_BACKUP_API_TOKEN` (both, and a different account from the first).
It is used when the first account's routes are over Alfred's budget, refused by Cloudflare or failing. It takes the same
models, rates, budget, share and consent. Its neurons, refusals and retries are kept apart, as the `cloudflare-backup`
rows in diagnostics. The first account is preferred again as soon as it can take a call.

- Requests go to that account too, so use only one you control.
- `LLM_FREE_ONLY` limits Alfred's budget per account; it cannot tell which plan either account is on.
- No Cloudflare rule found says whether a second free account may be used to get past the daily allocation (looked
  2026-11-30). Read their terms first: an account found breaking them can be suspended.

## Setup (Dokploy)

1. Cloudflare dashboard → **Workers AI** → **Use REST API**: copy the Account ID and create a Workers AI API token.
2. Dokploy → your Alfred compose → Environment, then redeploy:

```
LLM_PROVIDER_PRIMARY=groq
LLM_PROVIDER_FALLBACKS=cloudflare
LLM_FREE_ONLY=true
CLOUDFLARE_ENABLED=true
CLOUDFLARE_ALLOW_PRIVATE_DATA=true
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=
CLOUDFLARE_MODEL_CHAT=@cf/openai/gpt-oss-120b
CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS=31818
CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS=68182
CLOUDFLARE_MODEL_SMALL=@cf/openai/gpt-oss-20b
CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS=18182
CLOUDFLARE_SMALL_NEURONS_PER_M_OUTPUT_TOKENS=27273
CLOUDFLARE_DAILY_NEURON_BUDGET=9000
GROQ_MODEL_FALLBACK=openai/gpt-oss-20b
GROQ_PRICE_FALLBACK_INPUT_PER_MTOK=0.075
GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK=0.30
GROQ_MODEL_FAST=openai/gpt-oss-120b
GROQ_MODEL_REASONING=openai/gpt-oss-120b
GROQ_MODEL_CHAT=openai/gpt-oss-120b
```

Keep your other `GROQ_*` variables. The worker logs `inference ready` with the provider list, then one
`inference routed` line per call.

## Diagnostics

- Worker log, `inference routed`: provider, `why` (`preferred`, `waited`, `switched:<reason>`), every route's wait,
  allowance and expected latency, estimated and actual tokens and neurons, latency and time waited.
- `GET /v1/diagnostics/llm`: `routing` (the same, summed by provider and reason), `recentRouting` (last 20 calls),
  `providerSwitches`, `modelUsage`, and `providersToday` with failures by kind, token and estimate sums, waiting,
  neurons used and remaining, requests in flight and the live budget state. The `cloudflare` row has the UTC day
  (`today.neurons`) beside `neuronsLast24h` (whole hours, so up to one hour more; only what Alfred spent, counted from
  when this shipped), `allocationRefusals`, `capacityRefusals` and `rateLimited` counted apart, and
  `allocationBlocked` with the next time a request may try.

## Benchmarks

**Simulated** (`pnpm bench tests/bench/routing.bench.ts`, 2026-11-29). Production code from the agent loop to the
wire; providers, clock, latencies, prompt sizes and reply sizes are assumptions written at the top of the file. The
scripted "model" always answers correctly, so success means the calls got through.

| Ordinary day, 30 messages | Succeeded | Turn p50 / p95 (s) | Waited (s) | Groq tokens | Neurons |
| ------------------------- | --------- | ------------------ | ---------- | ----------- | ------- |
| Groq 120B only            | 5         | 7.3 / 7.4          | 361        | 143,659     | 0       |
| Cloudflare 120B only      | 21        | 7.3 / 9.8          | 23         | 0           | 8839    |
| 120B on both              | 29        | 6.8 / 9.8          | 21         | 95,156      | 8682    |
| 120B + 20B, share 0.5     | 30        | 5.5 / 9.8          | 16         | 194,560     | 5074    |
| 120B + 20B, share 0       | 30        | 5.5 / 9.8          | 16         | 194,560     | 3160    |
| 120B + 20B, share 1       | 30        | 5.5 / 9.8          | 16         | 194,560     | 5652    |

| Heavy day, 108 messages | Succeeded | Turn p50 / p95 (s) | Waited (s) | Groq tokens | Neurons |
| ----------------------- | --------- | ------------------ | ---------- | ----------- | ------- |
| 120B on both            | 37        | 7.2 / 18.6         | 219        | 242,580     | 8831    |
| 120B + 20B, share 0.5   | 72        | 2.1 / 9.8          | 71         | 487,411     | 8930    |
| 120B + 20B, share 0     | 79        | 2.1 / 9.8          | 17         | 486,460     | 8924    |
| 120B + 20B, share 1     | 64        | 2.0 / 9.8          | 126        | 484,367     | 8864    |

The 20B is assumed to be as slow as the 120B. Answer quality is not simulated. Turn times count successful turns only.
Groq token totals exceed the daily limit where the simulated budget refilled during the day.

**Real providers** (not yet run). Three runs of the same multi-turn scenarios, a few minutes apart. They spend the same
daily allowances as live Alfred, and fail more often if you have used much of them.

```bash
LIVE_ROUTING=groq LIVE_ONLY=D01,D06,D08,D11 LIVE_OUT=eval-results/routing.jsonl pnpm eval:live
LIVE_ROUTING=cloudflare LIVE_ONLY=D01,D06,D08,D11 LIVE_OUT=eval-results/routing.jsonl pnpm eval:live
LIVE_ROUTING=routed LIVE_ONLY=D01,D06,D08,D11 LIVE_OUT=eval-results/routing.jsonl pnpm eval:live
```

`eval-results/routing.md` compares task success, turn latency, waiting, calls and tokens by provider, and neurons.

## Live compatibility check

Real calls with synthetic data; it uses about a dozen calls of each provider's quota.

```bash
EVAL_GROQ_MODEL=openai/gpt-oss-120b GROQ_API_KEY=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_MODEL_CHAT=@cf/openai/gpt-oss-120b CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS=31818 \
CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS=68182 pnpm eval:providers
```

## Known limitations

- The 20B is a weaker model: how often it fails Alfred's tasks has not been measured (`pnpm eval:live`).
- Diagnostics show neurons used and remaining on the `cloudflare` row; per-model neurons are in `routing`.
- Groq's per-minute refill matches response headers seen in production. That its **daily** token limit also refills
  continuously is an assumption; if it is wrong, Groq's 429 and retry-after correct it.
- Daily token and per-minute request counts start full after Redis is emptied, and nothing outside this deployment
  (evaluations, other tools on the same keys) is counted until a header or a 429 shows it.
- Estimates are approximate; compare `avgEstimatedIn` with `avgActualIn` in diagnostics.
- Expected latency is one average per route, whatever the reply size.
- A waiting background run holds one of `WORKER_CONCURRENCY` slots.
- Only parameters every checked Cloudflare model lists are sent: no `tool_choice`, `parallel_tool_calls`,
  `reasoning_effort` or `stream_options`. `AGENT_REASONING_EFFORT` has no effect on Cloudflare.
- Without reported usage (streaming, timeouts) the worst-case neuron reservation stays charged.
- The neuron count is Alfred's estimate. Anything else using the same Cloudflare account is not in it; Cloudflare's
  own "allocation used" error stops Alfred for the day.
- Voice transcription and images stay on Groq, unless `CLOUDFLARE_STT_MODEL` is set (voice only; see Entrim section).
