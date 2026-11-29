# Inference providers and failover

The agent's own steps (every call that offers tools, including the replies) go to **GLM-4.7-Flash on Cloudflare
Workers AI** first. Calls without tools (conversation summaries) go to **GPT-OSS-120B on Groq** first. Each takes
over when the other cannot.

**Status:** built and tested with fakes, real Postgres and real Redis. **Never run against the real Cloudflare
endpoint**, so tool-calling compatibility there is unproven until `pnpm eval:providers` passes.

## How a call is routed

Order: `LLM_PROVIDER_PRIMARY`, then `LLM_PROVIDER_FALLBACKS`, then `GROQ_MODEL_FALLBACK` (a smaller Groq model, if
set) as the last resort. For calls that offer tools, `LLM_PROVIDER_TOOLS` is moved to the front. This is decided by
the request's shape only, never by what you wrote. Leave it unset to use Cloudflare purely as a backup.

A provider is passed over when:

| Reason                                        | What happens                                                          |
| --------------------------------------------- | --------------------------------------------------------------------- |
| Cooldown or budget wait over 2 s              | next provider at once                                                 |
| 429                                           | next provider; this one is left alone until its retry-after (max 1 h) |
| 5xx, timeout, connection, auth, garbled reply | next provider; breaker 15 s, doubling to 5 min, cleared by a success  |
| Request too large (413)                       | next provider                                                         |
| Empty reply (no text and no tool call)        | next provider; no breaker                                             |
| Cloudflare's daily budget cannot cover it     | skipped until 00:00 UTC                                               |
| Other rejected request on the primary (Groq)  | not switched: the agent loop tells the model to fix its tool call     |

If none can take the call now, the gate waits (up to 20 s) for the soonest one and the retry layer tries up to 4
times; a rate limit asking for more than 20 s is not retried at all. A chat message then gets the "Nothing's broken"
message at once. Background runs, and chat runs that already asked for approval or did something, are retried later.

Only the inference call is repeated. The whole conversation travels with every request, so a run can change provider
midway; tool execution, approvals and the journal are untouched. Tool-call ids that repeat are renamed, so a new call
can never be mistaken for one already executed. Nothing switches after text has been streamed.

The code: `failover.ts` (router), `quota.ts` (allowance), `openai.ts` and `cloudflare.ts` in
`packages/llm-provider`; wiring and the provider registry in `apps/agent-worker/src/llm.ts`. Another
OpenAI-compatible provider is a config like `cloudflare.ts` plus one registry entry and its env variables.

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
  `CLOUDFLARE_DAILY_NEURON_BUDGET` (9000). If Redis is unreachable, Cloudflare is not called. Background work may use
  only 70% (`LLM_BACKGROUND_RESERVE`).
- `LLM_FREE_ONLY=true` refuses a budget above 10,000. It cannot control your Groq plan: on a paid Groq plan, Groq
  bills as usual.
- **Capacity.** GLM-4.7-Flash costs 5,500 neurons per million input tokens and 36,400 per million output
  ([model](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/)). A call of 4,500 input and 200 output
  tokens is about 32 neurons: **roughly 280 such calls a day**. It thinks before answering by default, and thinking
  is billed as output, so real capacity can be lower. (gpt-oss-120b there would allow about 55.)

## Setup (Dokploy)

1. Cloudflare dashboard → **Workers AI** → **Use REST API**: copy the Account ID and create a Workers AI API token.
2. Check them first from your machine (below).
3. Dokploy → your Alfred compose → Environment, then redeploy:

```
LLM_PROVIDER_PRIMARY=groq
LLM_PROVIDER_FALLBACKS=cloudflare
LLM_PROVIDER_TOOLS=cloudflare
LLM_FREE_ONLY=true
CLOUDFLARE_ENABLED=true
CLOUDFLARE_ALLOW_PRIVATE_DATA=true
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=
CLOUDFLARE_MODEL_CHAT=@cf/zai-org/glm-4.7-flash
CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS=5500
CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS=36400
CLOUDFLARE_DAILY_NEURON_BUDGET=9000
```

Keep your `GROQ_*` variables, with the Groq chat model set to `openai/gpt-oss-120b`. The worker logs
`inference ready` with the provider list.

## Live check

Real calls with synthetic data; it uses about a dozen calls of each provider's quota.

```bash
EVAL_GROQ_MODEL=openai/gpt-oss-120b GROQ_API_KEY=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_MODEL_CHAT=@cf/zai-org/glm-4.7-flash CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS=5500 \
CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS=36400 pnpm eval:providers
```

It reports pass/fail, tokens, latency and neurons for: multi-turn tool calls, `response_format`, the output limit,
a reasoning task,
streaming, handing a run from each provider to the other, and (as information) whether Cloudflare accepts the
parameters Alfred leaves out. It is a compatibility check, not a quality benchmark; for quality use `pnpm eval:live`.

## Diagnostics

- `GET /v1/diagnostics/llm`: `modelUsage` by provider and model; `providerSwitches` with reasons; `providersToday`
  with successes, failures by kind, switches, interactive/background counts, tokens (incl. reasoning and cached),
  latency and waiting sums, neurons used and remaining, requests in flight and rate state.
- `GET /v1/diagnostics/latency`: `whatsappRepliesByFailover` compares end-to-end reply time with and without a
  switch. It is not a controlled comparison: replies that switched did so because Groq was unavailable. Compare it
  with `whatsappReplies` from a window before this was deployed.

## Known limitations

- Only parameters every checked model lists are sent: no `tool_choice`, `parallel_tool_calls`, `reasoning_effort`
  or `stream_options`. `AGENT_REASONING_EFFORT` has no effect on Cloudflare.
- GLM's published input schema does not describe chat messages (its examples use them), so accepting tool calls and
  tool results in history is exactly what the live check must prove. If Cloudflare rejects a request, Groq takes it.
- Most replies are written by GLM, not 120B. Its quality inside Alfred is unmeasured.
- GLM's own malformed tool calls that Cloudflare rejects are retried on Groq.
- Preference per kind of call is fixed.
- Latency affects routing only through timeouts and cooldowns.
- Thinking: by default nothing is sent, so a reasoning model decides for itself and its thinking is billed as output.
  `CLOUDFLARE_THINKING=off` sends `chat_template_kwargs: {enable_thinking: false}`; whether a given model honours or
  even accepts it is unverified (`pnpm eval:providers` runs a `cloudflare-nothink` row to compare).
- Requests in flight are counted, not capped.
- Without reported usage (streaming, timeouts) the worst-case neuron reservation stays charged.
- The neuron count is Alfred's estimate. Anything else using the same Cloudflare account is not in it; Cloudflare's
  own "allocation used" error stops Alfred for the day.
- The agent returns structured answers through tool calls; nothing in it uses `response_format` yet.
- Voice transcription and images stay on Groq.
