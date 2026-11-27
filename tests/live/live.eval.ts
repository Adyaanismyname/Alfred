import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { it } from 'vitest';
import { GroqProvider } from '@alfred/llm-provider/groq';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';
import { PacedProvider } from './pace.js';
import { markdown } from './report.js';
import { runMatrix } from './run.js';
import { SCENARIOS } from './scenarios.js';
import { VARIANTS } from './variants.js';

/**
 * Real-model evaluation. Configure with environment variables:
 *   GROQ_API_KEY               required
 *   LIVE_MODELS                label=model-id[,label=model-id]   e.g. 120b=openai/gpt-oss-120b,20b=openai/gpt-oss-20b
 *   LIVE_JUDGE_MODEL           model that grades naturalness (default: the first model)
 *   LIVE_VARIANTS              comma list or "all" (default: baseline,context)
 *   LIVE_SET                   dev | heldout | all (default all)   LIVE_ONLY=D01,D06 picks scenarios
 *   LIVE_REPS                  repetitions per scenario (default 1)
 *   LIVE_TOKEN_BUDGET          stop starting new scenarios after this many tokens (default 150000)
 *   LIVE_OUT                   results file (JSONL, resumable)
 */
const env = process.env;
dbDescribe('live evaluation', () => {
  it('runs the matrix and writes a report', async () => {
    if (!env.GROQ_API_KEY)
      throw new Error('Set GROQ_API_KEY (in .env or the shell) to run the live evaluation.');
    const modelSpec = (env.LIVE_MODELS ?? '')
      .split(',')
      .filter(Boolean)
      .map((s) => s.split('=') as [string, string]);
    if (!modelSpec.length)
      throw new Error(
        'Set LIVE_MODELS, e.g. LIVE_MODELS=120b=openai/gpt-oss-120b,20b=openai/gpt-oss-20b',
      );
    const zero = { inputPerMTokUsd: 0, outputPerMTokUsd: 0 };
    const mk = (id: string) =>
      new GroqProvider({
        apiKey: env.GROQ_API_KEY!,
        models: { fast: id, reasoning: id, chat: id },
        pricing: { fast: zero, reasoning: zero, chat: zero },
        timeoutMs: 120_000,
      });
    const models = Object.fromEntries(
      modelSpec.map(([label, id]) => {
        const p = new PacedProvider(mk(id), {
          log: (m) => console.log(`    [pace ${label}] ${m}`),
        });
        return [label, { llm: p, tokens: () => p.totalTokens }];
      }),
    );
    const judgeModel = env.LIVE_JUDGE_MODEL ?? modelSpec[0]![1];
    const judge = new PacedProvider(mk(judgeModel), {
      log: (m) => console.log(`    [pace judge] ${m}`),
    });
    const variants = !env.LIVE_VARIANTS
      ? ['baseline', 'context']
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
