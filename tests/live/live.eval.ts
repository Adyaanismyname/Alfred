import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { it } from 'vitest';
import {
  cloudflareProvider,
  InMemoryRateStore,
  InMemoryUsageStore,
  type LlmProvider,
} from '@alfred/llm-provider';
import { GroqProvider } from '@alfred/llm-provider/groq';
import { cloudflareEnv, groqEnv, llmRoutingEnv, parseEnv } from '@alfred/config';
import { createLogger } from '@alfred/observability';
import { buildLlm } from '../../apps/agent-worker/src/llm.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';
import { PacedProvider } from './pace.js';
import { markdown } from './report.js';
import { runMatrix } from './run.js';
import { SCENARIOS } from './scenarios.js';
import { VARIANTS } from './variants.js';

/**
 * Real-model evaluation. Configure with environment variables:
 *   GROQ_API_KEY               required, unless CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN are used instead
 *                              (spends the same daily free allocation as production)
 *   LIVE_MODELS                label=model-id[,label=model-id]   e.g. 120b=openai/gpt-oss-120b,20b=openai/gpt-oss-20b
 *   LIVE_JUDGE_MODEL           model that grades naturalness (default: the first model); "none" spends nothing on it
 *   LIVE_VARIANTS              comma list or "all" (default: baseline,context)
 *   LIVE_SET                   dev | heldout | all (default all)   LIVE_ONLY=D01,D06 picks scenarios
 *   LIVE_REPS                  repetitions per scenario (default 1)
 *   LIVE_TOKEN_BUDGET          stop starting new scenarios after this many tokens (default 150000)
 *   LIVE_OUT                   results file (JSONL, resumable)
 *
 * Routing benchmark: LIVE_ROUTING=groq | cloudflare | routed (needs GROQ_API_KEY, CLOUDFLARE_ACCOUNT_ID and
 * CLOUDFLARE_API_TOKEN). Runs the production router with that configuration; LIVE_MODELS is not used and nothing judges
 * the replies, so only the providers under test are called. Run the three one after another, a few minutes apart, with
 * the same LIVE_OUT: the report compares them. LIVE_NEURON_BUDGET (default 3000) caps this run's Cloudflare use, which
 * counts against the same daily allowance as production and is not known to it: use a Workers Free account.
 */
const env = process.env;

/** The production router, configured as one of the three things being compared. */
async function routed(mode: string): Promise<LlmProvider> {
  if (!['groq', 'cloudflare', 'routed'].includes(mode))
    throw new Error('LIVE_ROUTING must be groq, cloudflare or routed');
  const model = 'openai/gpt-oss-120b';
  const config = parseEnv(groqEnv.extend(llmRoutingEnv.shape).extend(cloudflareEnv.shape), {
    GROQ_MODEL_FAST: model,
    GROQ_MODEL_REASONING: model,
    GROQ_PRICE_FAST_INPUT_PER_MTOK: '0',
    GROQ_PRICE_FAST_OUTPUT_PER_MTOK: '0',
    GROQ_PRICE_REASONING_INPUT_PER_MTOK: '0',
    GROQ_PRICE_REASONING_OUTPUT_PER_MTOK: '0',
    CLOUDFLARE_MODEL_CHAT: `@cf/${model}`,
    CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS: '31818',
    CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS: '68182',
    ...env,
    CLOUDFLARE_ENABLED: 'true',
    CLOUDFLARE_ALLOW_PRIVATE_DATA: 'true', // the scenarios are synthetic
    CLOUDFLARE_DAILY_NEURON_BUDGET: env.LIVE_NEURON_BUDGET ?? '3000',
    LLM_PROVIDER_PRIMARY: mode === 'cloudflare' ? 'cloudflare' : 'groq',
    LLM_PROVIDER_FALLBACKS: mode === 'routed' ? 'cloudflare' : '',
    LLM_PROVIDER_TOOLS: '',
    GROQ_MODEL_FALLBACK: '',
  });
  const { llm } = await buildLlm(
    { ...config, LLM_BACKGROUND_RESERVE: 0.3 },
    {
      rateStore: () => new InMemoryRateStore(),
      usage: new InMemoryUsageStore(),
      log: createLogger({ service: 'eval', level: 'info' }),
    },
  );
  return llm;
}
dbDescribe('live evaluation', () => {
  it('runs the matrix and writes a report', async () => {
    const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: apiToken } = env;
    const routing = env.LIVE_ROUTING;
    if (!env.GROQ_API_KEY && !(accountId && apiToken))
      throw new Error(
        'Set GROQ_API_KEY, or CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (in .env or the shell).',
      );
    const modelSpec = (env.LIVE_MODELS ?? '')
      .split(',')
      .filter(Boolean)
      .map((s) => s.split('=') as [string, string]);
    if (!modelSpec.length && !routing)
      throw new Error(
        'Set LIVE_MODELS, e.g. LIVE_MODELS=120b=openai/gpt-oss-120b,20b=openai/gpt-oss-20b',
      );
    const zero = { inputPerMTokUsd: 0, outputPerMTokUsd: 0 };
    const mk = (id: string) =>
      env.GROQ_API_KEY
        ? new GroqProvider({
            apiKey: env.GROQ_API_KEY,
            models: { fast: id, reasoning: id, chat: id },
            pricing: { fast: zero, reasoning: zero, chat: zero },
            timeoutMs: 120_000,
          })
        : cloudflareProvider({
            accountId: accountId!,
            apiToken: apiToken!,
            model: id,
            timeoutMs: 120_000,
          });
    const counted = (llm: LlmProvider) => {
      let tokens = 0;
      return {
        llm: {
          name: llm.name,
          chat: async (...args: Parameters<LlmProvider['chat']>) => {
            const r = await llm.chat(...args);
            tokens += r.usage.inputTokens + r.usage.outputTokens;
            return r;
          },
        },
        tokens: () => tokens,
      };
    };
    const models: Record<string, { llm: LlmProvider; tokens: () => number }> = Object.fromEntries(
      (routing ? [] : modelSpec).map(([label, id]) => {
        const p = new PacedProvider(mk(id), {
          log: (m) => console.log(`    [pace ${label}] ${m}`),
        });
        return [label, { llm: p, tokens: () => p.totalTokens }];
      }),
    );
    // pacing would hide the very waiting the routing benchmark measures, so the router is used as it is
    if (routing) models[routing] = counted(await routed(routing));
    const judge =
      routing || env.LIVE_JUDGE_MODEL === 'none'
        ? undefined
        : new PacedProvider(mk(env.LIVE_JUDGE_MODEL ?? modelSpec[0]![1]), {
            log: (m) => console.log(`    [pace judge] ${m}`),
          });
    const variants = !env.LIVE_VARIANTS
      ? routing
        ? ['catalog-cache']
        : ['baseline', 'context']
      : env.LIVE_VARIANTS === 'all'
        ? VARIANTS.map((v) => v.name)
        : env.LIVE_VARIANTS.split(',');
    const only = env.LIVE_ONLY?.split(',').filter(Boolean);
    const set = env.LIVE_SET ?? 'all';
    const scenarios = SCENARIOS.filter(
      (s) => (set === 'all' || s.set === set) && (!only || only.some((o) => s.id.startsWith(o))),
    );
    const prisma = testPrisma();
    const out = env.LIVE_OUT ?? 'eval-results/live.jsonl';
    const budget = Number(env.LIVE_TOKEN_BUDGET ?? 150_000);
    try {
      const results = await runMatrix({
        prisma,
        models,
        judge,
        variants,
        scenarios,
        reps: Number(env.LIVE_REPS ?? 1),
        tokenBudget: budget,
        outFile: out,
        log: (m) => console.log(m),
      });
      // The report covers everything in the file (several sessions), not just this run.
      const all = existsSync(out)
        ? readFileSync(out, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : results;
      const md = out.replace(/\.jsonl$/, '') + '.md';
      mkdirSync('eval-results', { recursive: true });
      writeFileSync(md, markdown(all, { date: new Date().toISOString(), budget }));
      console.log(`\nreport: ${md}`);
    } finally {
      await resetDb(prisma);
      await prisma.$disconnect();
    }
  });
});
