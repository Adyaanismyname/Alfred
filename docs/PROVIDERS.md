# Inference providers and capacity routing

**GPT-OSS-120B on both Groq and Cloudflare Workers AI.** Each model call (not each run) is routed on its own: Groq
whenever it has capacity, because it is much faster; Cloudflare when a request does not fit Groq, when waiting for Groq
would be slower, or when Groq fails. It is arithmetic only: no model decides, and no message text is looked at.

**Status:** built and tested with fakes, real Postgres and real Redis, and a simulated benchmark. **The routing has not
been run against the real providers.**

## How a call is routed

1. **Estimate** each route's cost: the whole serialized request (system prompt, history, tool calls and results, tool
   schemas) in UTF-8 bytes divided by a measured bytes-per-token ratio (3.5 to start), plus the expected reply (a
   moving average of real replies, 400 to start, never above the request's limit).
2. **Capacity.** Groq: four continuously refilling budgets per model (requests and tokens, per minute and per day) kept
   in Redis. Per-minute tokens and daily requests are overwritten by Groq's response headers, less the calls still in
   flight; Groq sends no header for the other two, so those are Alfred's own count. Cloudflare: the daily neuron budget.
3. **Choose.** Providers are preferred in configured order. Waiting `w` for Groq is accepted while
   `w + Groq's latency <= Cloudflare's wait + latency + LLM_ROUTING_PREFER_PRIMARY_MS` (latencies are moving averages
   of real calls). A background call waits for Groq up to `LLM_ROUTING_BACKGROUND_MAX_WAIT_MS`, keeping Cloudflare for
   you.
4. **Book** the capacity atomically before sending, so concurrent calls cannot spend the same tokens. If another call
   got there first, the next route takes it. An interactive call may book ahead and queue; a background call never
   does, and leaves `LLM_BACKGROUND_RESERVE` (30%) of every budget and of the neurons untouched.
5. **Settle** from the response: real usage replaces the estimate. Cached input is credited only when the provider
   reports it, never predicted. A refused call is given back; after a timeout or broken connection the booking stands.

| Why the preferred provider is passed over                  | What happens                                           |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| Its wait beats the allowance above                         | next provider, at once                                 |
| Request larger than a minute's tokens (or the set maximum) | next provider                                          |
| 429                                                        | next provider; left alone until retry-after (max 1 h)  |
| 5xx, timeout, connection, auth                             | next provider; breaker 15 s, doubling to 5 min         |
| Empty reply, or a tool call without a name or JSON object  | next provider (a failed inference); no breaker         |
| Request too large (413)                                    | next provider                                          |
| Other rejected request on the primary                      | not switched: the agent loop tells the model to fix it |
| Cloudflare's daily budget cannot cover it                  | skipped until 00:00 UTC                                |

If no provider can take the call within `LLM_ROUTING_MAX_WAIT_MS` (20 s), the call is refused at once: a chat message
gets the "Nothing's broken" reply and background runs are retried later.

Only the inference call is repeated. The whole conversation travels with every request, so a run can change provider
midway; tool execution, approvals and the journal are untouched. Tool-call ids that repeat are renamed. Nothing
switches after text has been streamed.

The code: `gate.ts` (estimate and capacity), `failover.ts` (router), `quota.ts` (neurons), `openai.ts` and
`cloudflare.ts` in `packages/llm-provider`; Redis state in `packages/task-engine/src/rate-store.ts`; wiring in
`apps/agent-worker/src/llm.ts`.

## Settings

| Variable                                 | Default                   | Meaning                                                                           |
| ---------------------------------------- | ------------------------- | --------------------------------------------------------------------------------- |
| `LLM_ROUTING_PREFER_PRIMARY_MS`          | 2000                      | Extra delay worth accepting to stay on Groq. Higher saves neurons, slows replies. |
| `LLM_ROUTING_MAX_WAIT_MS`                | 20000                     | Longest a chat call waits                                                         |
| `LLM_ROUTING_BACKGROUND_MAX_WAIT_MS`     | 60000                     | Longest a background call waits for Groq (holds a worker slot)                    |
| `LLM_ROUTING_EXPECTED_OUTPUT_TOKENS`     | 400                       | Reply size until measured                                                         |
| `GROQ_LIMIT_RPM` / `RPD` / `TPM` / `TPD` | 30 / 1000 / 8000 / 200000 | Check [your limits](https://console.groq.com/settings/limits)                     |
| `GROQ_MAX_REQUEST_TOKENS`                | unset                     | Send larger requests to Cloudflare                                                |
| `GROQ_EXPECTED_LATENCY_MS`               | 1000                      | Until measured                                                                    |
| `CLOUDFLARE_EXPECTED_LATENCY_MS`         | 4000                      | Until measured                                                                    |
| `CLOUDFLARE_DAILY_NEURON_BUDGET`         | 9000                      | Never above 10000 in free-only mode                                               |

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
- `LLM_FREE_ONLY=true` refuses a budget above 10,000. It cannot control your Groq plan: on a paid Groq plan, Groq
  bills as usual.
- **Capacity, as arithmetic.** A call of 5,000 input and 250 output tokens (typical in production) is about 176
  neurons on Cloudflare, so **about 50 a day**; Groq's 200,000 daily tokens are **about 38** more. Requests above
  Groq's 8,000 tokens a minute can only go to Cloudflare. Smaller prompts are the only way to get more for free.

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
CLOUDFLARE_DAILY_NEURON_BUDGET=9000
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
  neurons used and remaining, requests in flight and the live budget state.

## Benchmarks

**Simulated** (`pnpm bench tests/bench/routing.bench.ts`, 2026-11-29). Production code from the agent loop to the
wire; providers, clock, latencies, prompt sizes and reply sizes are assumptions written at the top of the file. The
scripted "model" always answers correctly, so success means the calls got through.

| Ordinary day, 30 messages    | Succeeded | Turn p50 / p95 (s) | Waited (s) | Groq tokens | Neurons |
| ---------------------------- | --------- | ------------------ | ---------- | ----------- | ------- |
| Groq only                    | 5         | 7.3 / 7.4          | 361        | 143,654     | 0       |
| Groq only, waits up to 2 min | 25        | 54.2 / 101.7       | 1258       | 267,446     | 0       |
| Cloudflare only              | 21        | 7.3 / 9.8          | 23         | 0           | 8840    |
| Routed (default)             | 29        | 6.8 / 9.8          | 21         | 95,153      | 8684    |
| Routed, prefers Groq 10 s    | 30        | 7.5 / 15.8         | 95         | 121,231     | 8128    |
| Routed, prefers Groq 20 s    | 30        | 18.1 / 22.6        | 284        | 143,654     | 7416    |

On a heavy day (108 messages, far above both free allowances): Groq only 11, Groq with long waits 19, Cloudflare only
19, routed 39 (38 and 39 with longer preference). Turn times count successful turns only. Groq token totals exceed
200,000 where the simulated daily budget refilled during the day.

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

- Groq's per-minute refill matches response headers seen in production. That its **daily** token limit also refills
  continuously is an assumption; if it is wrong, Groq's 429 and retry-after correct it.
- Daily token and per-minute request counts start full after Redis is emptied, and nothing outside this deployment
  (evaluations, other tools on the same keys) is counted until a header or a 429 shows it.
- Estimates are approximate; compare `avgEstimatedIn` with `avgActualIn` in diagnostics.
- Expected latency is one average per provider, whatever the reply size.
- A waiting background run holds one of `WORKER_CONCURRENCY` slots.
- Only parameters every checked Cloudflare model lists are sent: no `tool_choice`, `parallel_tool_calls`,
  `reasoning_effort` or `stream_options`. `AGENT_REASONING_EFFORT` has no effect on Cloudflare.
- Without reported usage (streaming, timeouts) the worst-case neuron reservation stays charged.
- The neuron count is Alfred's estimate. Anything else using the same Cloudflare account is not in it; Cloudflare's
  own "allocation used" error stops Alfred for the day.
- Voice transcription and images stay on Groq.
