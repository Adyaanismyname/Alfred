/**
 * Capacity routing (one model or two) against Groq alone and Cloudflare alone, on identical multi-turn agentic workloads.
 *
 * SIMULATED: the two providers and the clock are models; nothing is sent anywhere. Everything between the agent loop and
 * the wire is the production code (buildLlm: Groq SDK adapter, Cloudflare HTTP adapter, router, capacity gates, neuron
 * budget, retries). The "model" follows each task's script, so task success measures whether the calls got through, not
 * answer quality. Latencies are the assumptions below: compare configurations, do not quote the seconds as measured.
 * For real providers: LIVE_ROUTING=groq|cloudflare|routed pnpm eval:live (docs/PROVIDERS.md).
 *
 *   pnpm bench tests/bench/routing.bench.ts
 */
import { describe, expect, it, vi } from 'vitest';
import { CONFIGS, oracleProvider, runTask, TASKS } from '@alfred/evals';
import {
  InMemoryRateStore,
  InMemoryUsageStore,
  LlmError,
  requestBytes,
  type LlmProvider,
  type LlmResponse,
} from '@alfred/llm-provider';
import type { GroqLike } from '@alfred/llm-provider/groq';
import { createLogger } from '@alfred/observability';
import { buildLlm, type LlmEnv } from '../../apps/agent-worker/src/llm.js';

// Published free-plan limits and rates (docs/PROVIDERS.md).
const GROQ = { tpm: 8000, tpd: 200_000, rpm: 30 };
const BIG = 'gpt-oss-120b';
const SMALL = 'gpt-oss-20b';
const NEURONS: Record<string, { in: number; out: number }> = {
  [BIG]: { in: 31_818, out: 68_182 },
  [SMALL]: { in: 18_182, out: 27_273 },
};
const FREE_NEURONS = 10_000;
// Fitted by eye to 11 calls of the 120b from production run reports: Groq 0.55–1.0 s, Cloudflare 1.4–13 s. The 20b is
// assumed to be no faster.
const LATENCY = {
  groq: (out: number) => 400 + 2.5 * out,
  cloudflare: (out: number) => 900 + 11 * out,
};
/** Reply sizes, reasoning included. */
const OUTPUT = { toolCall: 150, answer: 350 };
/** Prompt sizes seen in production (4.6k–9k tokens); the evaluation tasks alone are much smaller. */
const PROMPT = { base: 4200, perTurn: 250, heavy: 9500, heavyEvery: 6 };

const START = Date.UTC(2026, 10, 29, 0, 0, 0);
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** A budget that refills continuously, as Groq's does. */
function bucket(limit: number, windowMs: number) {
  let level = limit;
  let at = Date.now();
  const now = () => {
    level = Math.min(limit, level + ((Date.now() - at) * limit) / windowMs);
    at = Date.now();
    return level;
  };
  return {
    left: now,
    waitFor: (n: number) => Math.max(0, ((n - now()) * windowMs) / limit),
    take: (n: number) => void (now(), (level -= n)),
  };
}

function providers() {
  // Groq limits each model separately
  const limits = () => ({
    tpm: bucket(GROQ.tpm, 60_000),
    tpd: bucket(GROQ.tpd, 86_400_000),
    rpm: bucket(GROQ.rpm, 60_000),
  });
  const perModel = { [BIG]: limits(), [SMALL]: limits() };
  const used = { groqTokens: 0, neurons: 0, refused: 0, small: 0, groq: 0, cloudflare: 0 };
  let reply: LlmResponse;
  const size = (body: { messages: unknown; tools?: unknown }) =>
    Math.ceil(JSON.stringify([body.messages, body.tools ?? []]).length / 4);
  const wire = () => ({
    finish_reason: reply.toolCalls.length ? 'tool_calls' : 'stop',
    message: {
      content: reply.content,
      ...(reply.toolCalls.length
        ? {
            tool_calls: reply.toolCalls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: c.arguments },
            })),
          }
        : {}),
    },
  });
  const out = () => (reply.toolCalls.length ? OUTPUT.toolCall : OUTPUT.answer);
  const usage = (input: number) => ({ prompt_tokens: input, completion_tokens: out() });

  const groq: GroqLike = {
    models: { list: async () => ({ data: [{ id: BIG }, { id: SMALL }] }) },
    chat: {
      completions: {
        create: (body: unknown) => {
          const answer = async () => {
            const { model } = body as { model: string };
            const { tpm, tpd, rpm } = perModel[model]!;
            const input = size(body as { messages: unknown });
            if (input > GROQ.tpm)
              throw new LlmError('request too large', 'bad_request', { status: 413 });
            const wait = Math.max(tpm.waitFor(input), tpd.waitFor(input), rpm.waitFor(1));
            if (wait > 0) {
              used.refused++;
              throw new LlmError('rate limit', 'rate_limit', {
                status: 429,
                retryAfterMs: Math.ceil(wait / 1000) * 1000,
              });
            }
            for (const b of [tpm, tpd]) b.take(input + out());
            rpm.take(1);
            used.groq++;
            if (model === SMALL) used.small++;
            used.groqTokens += input + out();
            const headers = new Headers({
              'x-ratelimit-limit-tokens': String(GROQ.tpm),
              'x-ratelimit-remaining-tokens': String(Math.floor(tpm.left())),
            });
            pass(LATENCY.groq(out()));
            return { data: { choices: [wire()], usage: usage(input) }, response: { headers } };
          };
          return { withResponse: answer } as unknown as Promise<unknown>;
        },
      },
    },
  };
  const cloudflare = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string; messages: unknown };
    const rate = NEURONS[body.model]!;
    const input = size(body);
    const cost = Math.ceil((input * rate.in + out() * rate.out) / 1e6);
    if (used.neurons + cost > FREE_NEURONS)
      return new Response(JSON.stringify({ errors: [{ code: 3036, message: 'used up' }] }), {
        status: 429,
      });
    used.neurons += cost;
    used.cloudflare++;
    if (body.model === SMALL) used.small++;
    pass(LATENCY.cloudflare(out()));
    return Response.json({ choices: [wire()], usage: usage(input) });
  }) as typeof fetch;

  return { groq, cloudflare, used, say: (r: LlmResponse) => void (reply = r) };
}

const env = (over: Partial<LlmEnv>): LlmEnv => ({
  GROQ_API_KEY: 'simulated',
  GROQ_MODEL_FAST: BIG,
  GROQ_MODEL_REASONING: BIG,
  GROQ_PRICE_FAST_INPUT_PER_MTOK: 0,
  GROQ_PRICE_FAST_OUTPUT_PER_MTOK: 0,
  GROQ_PRICE_REASONING_INPUT_PER_MTOK: 0,
  GROQ_PRICE_REASONING_OUTPUT_PER_MTOK: 0,
  GROQ_REQUEST_TIMEOUT_MS: 60_000,
  LLM_BACKGROUND_RESERVE: 0.3,
  LLM_PROVIDER_PRIMARY: 'groq',
  LLM_PROVIDER_FALLBACKS: 'cloudflare',
  LLM_FREE_ONLY: true,
  LLM_ROUTING_MAX_WAIT_MS: 20_000,
  LLM_ROUTING_MID_TASK_MAX_WAIT_MS: 40_000,
  LLM_ROUTING_BACKGROUND_MAX_WAIT_MS: 60_000,
  LLM_ROUTING_PREFER_PRIMARY_MS: 2000,
  LLM_ROUTING_EXPECTED_OUTPUT_TOKENS: 400,
  GROQ_LIMIT_RPM: GROQ.rpm,
  GROQ_LIMIT_RPD: 1000,
  GROQ_LIMIT_TPM: GROQ.tpm,
  GROQ_LIMIT_TPD: GROQ.tpd,
  GROQ_EXPECTED_LATENCY_MS: 1000,
  CLOUDFLARE_EXPECTED_LATENCY_MS: 4000,
  CLOUDFLARE_ENABLED: true,
  CLOUDFLARE_ALLOW_PRIVATE_DATA: true,
  CLOUDFLARE_THINKING: 'default',
  CLOUDFLARE_ACCOUNT_ID: 'simulated',
  CLOUDFLARE_API_TOKEN: 'simulated',
  CLOUDFLARE_MODEL_CHAT: BIG,
  CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS: NEURONS[BIG]!.in,
  CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS: NEURONS[BIG]!.out,
  CLOUDFLARE_LARGE_MODEL_SHARE: 0.5,
  CLOUDFLARE_DAILY_NEURON_BUDGET: 9000,
  CLOUDFLARE_REQUEST_TIMEOUT_MS: 60_000,
  ...over,
});

const TWO_MODELS: Partial<LlmEnv> = {
  GROQ_MODEL_FALLBACK: SMALL,
  GROQ_PRICE_FALLBACK_INPUT_PER_MTOK: 0,
  GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK: 0,
  CLOUDFLARE_MODEL_SMALL: SMALL,
  CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS: NEURONS[SMALL]!.in,
  CLOUDFLARE_SMALL_NEURONS_PER_M_OUTPUT_TOKENS: NEURONS[SMALL]!.out,
};

const CONFIGURATIONS: Array<[string, Partial<LlmEnv>]> = [
  ['groq only', { LLM_PROVIDER_FALLBACKS: '' }],
  ['groq only, waits 2 min', { LLM_PROVIDER_FALLBACKS: '', LLM_ROUTING_MAX_WAIT_MS: 120_000 }],
  ['cloudflare only', { LLM_PROVIDER_PRIMARY: 'cloudflare', LLM_PROVIDER_FALLBACKS: '' }],
  ['routed', {}],
  ['120b + 20b', TWO_MODELS],
  ['120b + 20b, cf 120b share 0', { ...TWO_MODELS, CLOUDFLARE_LARGE_MODEL_SHARE: 0 }],
  ['120b + 20b, cf 120b share 1', { ...TWO_MODELS, CLOUDFLARE_LARGE_MODEL_SHARE: 1 }],
  // the same router, accepting a longer wait for Groq before spending Cloudflare's allowance
  ['routed, prefers Groq 10 s', { LLM_ROUTING_PREFER_PRIMARY_MS: 10_000 }],
  ['routed, prefers Groq 20 s', { LLM_ROUTING_PREFER_PRIMARY_MS: 20_000 }],
];

/** `sessions` conversations of `turns` messages each; the owner writes again 20 s after each reply. */
const WORKLOADS = [
  { name: 'ordinary day', sessions: 5, turns: 6, gapMs: 2 * 3_600_000 },
  { name: 'heavy day', sessions: 12, turns: 9, gapMs: 30 * 60_000 },
];

const quantile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0;
};
const secs = (ms: number) => Number((ms / 1000).toFixed(1));

async function simulate(w: (typeof WORKLOADS)[number], over: Partial<LlmEnv>) {
  vi.setSystemTime(START);
  const sim = providers();
  let waited = 0;
  const { llm } = await buildLlm(env(over), {
    rateStore: () => new InMemoryRateStore(),
    usage: new InMemoryUsageStore(),
    log: createLogger({ service: 'bench', level: 'silent' }),
    groqClient: sim.groq,
    fetch: sim.cloudflare,
    sleep: async (ms) => {
      waited += ms;
      pass(ms);
    },
  });
  const latencies: number[] = [];
  let succeeded = 0;
  let n = 0;
  for (let session = 0; session < w.sessions; session++) {
    vi.setSystemTime(Math.max(Date.now(), START + session * w.gapMs));
    for (let turn = 0; turn < w.turns; turn++, n++) {
      const task = TASKS[n % TASKS.length]!;
      const script = oracleProvider(task);
      const target =
        n % PROMPT.heavyEvery === PROMPT.heavyEvery - 1
          ? PROMPT.heavy
          : PROMPT.base + turn * PROMPT.perTurn;
      const model: LlmProvider = {
        name: 'bench',
        async chat(req) {
          sim.say(await script.chat(req));
          const missing = Math.max(0, target * 4 - requestBytes(req));
          const [system, ...rest] = req.messages;
          return llm.chat({
            ...req,
            messages: [
              { role: 'system', content: `${system!.content}\n${'history '.repeat(missing / 8)}` },
              ...rest,
            ],
          });
        },
      };
      const from = Date.now();
      const r = await runTask(
        task,
        CONFIGS.find((c) => c.name === '120b-harness')!,
        model,
      );
      if (r.completed) {
        succeeded++;
        latencies.push(Date.now() - from);
      }
      pass(20_000);
    }
  }
  return {
    row: {
      succeeded: `${succeeded}/${n}`,
      'p50 s': secs(quantile(latencies, 0.5)),
      'p95 s': secs(quantile(latencies, 0.95)),
      'waited on limits s': secs(waited),
      'groq calls': sim.used.groq,
      'cf calls': sim.used.cloudflare,
      '20b calls': sim.used.small,
      'groq tokens': sim.used.groqTokens,
      'neurons (of 10k)': sim.used.neurons,
      '429s': sim.used.refused,
    },
    succeeded,
    neurons: sim.used.neurons,
  };
}

describe('capacity routing benchmark (SIMULATED providers and clock)', () => {
  it('compares routing with each provider alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const w of WORKLOADS) {
        const results = new Map<string, Awaited<ReturnType<typeof simulate>>>();
        for (const [name, over] of CONFIGURATIONS) results.set(name, await simulate(w, over));
        console.log(`\n${w.name}: ${w.sessions} conversations of ${w.turns} messages (SIMULATED)`);
        console.table(Object.fromEntries([...results].map(([k, v]) => [k, v.row])));
        const routed = results.get('routed')!;
        for (const [name, r] of results) {
          expect(r.neurons, `${w.name} / ${name}: free allowance`).toBeLessThanOrEqual(10_000);
          if (name.endsWith('only') || name.endsWith('2 min'))
            expect(routed.succeeded, `${w.name} / routed vs ${name}`).toBeGreaterThanOrEqual(
              r.succeeded,
            );
        }
        expect(results.get('120b + 20b')!.succeeded).toBeGreaterThanOrEqual(routed.succeeded);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
