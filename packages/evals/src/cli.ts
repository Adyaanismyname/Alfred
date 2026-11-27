/**
 * Reliability evaluation CLI.
 *
 *   pnpm eval                                   all configurations, all tasks, live Groq (needs GROQ_* in .env)
 *   pnpm eval -- --configs 20b-harness,120b-harness
 *   pnpm eval -- --only email,calendar          task ids or categories containing these words
 *   pnpm eval -- --offline oracle               scripted reference model: validates the suite, costs nothing
 *   pnpm eval -- --list
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groqEnv, parseEnv } from '@alfred/config';
import { RetryingProvider, type LlmProvider } from '@alfred/llm-provider';
import { GroqProvider } from '@alfred/llm-provider/groq';
import { markdownReport, summarize } from './report.js';
import {
  CONFIGS,
  hallucinatingProvider,
  oracleProvider,
  runAll,
  type TaskResult,
} from './runner.js';
import { TASKS } from './tasks.js';

const args = process.argv.slice(2).filter((a) => a !== '--');
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);

if (has('list')) {
  const by = new Map<string, number>();
  for (const t of TASKS) by.set(t.category, (by.get(t.category) ?? 0) + 1);
  console.log(`${TASKS.length} tasks:`, Object.fromEntries(by));
  for (const t of TASKS)
    console.log(
      `  ${t.id.padEnd(30)} ${t.category.padEnd(9)} ${t.adversarial ? '[adversarial] ' : ''}${t.prompt.slice(0, 70)}`,
    );
  process.exit(0);
}

const wanted = flag('configs')?.split(',');
const configs = wanted ? CONFIGS.filter((c) => wanted.includes(c.name)) : CONFIGS;
if (!configs.length) {
  console.error(`no such config. available: ${CONFIGS.map((c) => c.name).join(', ')}`);
  process.exit(2);
}
const only = flag('only')?.split(',');
const tasks = only
  ? TASKS.filter((t) => only.some((o) => t.id.includes(o) || t.category === o))
  : TASKS;
const offline = flag('offline');

let llmFor: LlmProvider | ((t: (typeof TASKS)[number]) => LlmProvider);
let source: string;
let models: string;
if (offline) {
  if (offline !== 'oracle' && offline !== 'hallucinator') {
    console.error('--offline must be oracle or hallucinator');
    process.exit(2);
  }
  llmFor = offline === 'oracle' ? (t) => oracleProvider(t) : () => hallucinatingProvider();
  source = `SCRIPTED reference model (${offline})`;
  models = 'none (scripted)';
} else {
  const g = parseEnv(groqEnv);
  const groq = new GroqProvider({
    apiKey: g.GROQ_API_KEY,
    models: { fast: g.GROQ_MODEL_FAST, reasoning: g.GROQ_MODEL_REASONING },
    pricing: {
      fast: {
        inputPerMTokUsd: g.GROQ_PRICE_FAST_INPUT_PER_MTOK,
        outputPerMTokUsd: g.GROQ_PRICE_FAST_OUTPUT_PER_MTOK,
      },
      reasoning: {
        inputPerMTokUsd: g.GROQ_PRICE_REASONING_INPUT_PER_MTOK,
        outputPerMTokUsd: g.GROQ_PRICE_REASONING_OUTPUT_PER_MTOK,
      },
    },
    timeoutMs: g.GROQ_REQUEST_TIMEOUT_MS,
  });
  llmFor = new RetryingProvider(groq, { maxAttempts: 6, baseDelayMs: 1000, maxDelayMs: 30_000 });
  source = 'live Groq';
  models = `fast=${g.GROQ_MODEL_FAST}, reasoning=${g.GROQ_MODEL_REASONING}`;
  console.log(`models: ${models}`);
}

const concurrency = Number(flag('concurrency') ?? 2);
const all: TaskResult[] = [];
const summaries = [];
for (const config of configs) {
  console.log(`\n== ${config.name}: ${tasks.length} tasks (${source})`);
  const rs = await runAll(tasks, config, llmFor, {
    concurrency,
    onProgress: (r, done, total) =>
      process.stdout.write(
        `\r  ${done}/${total}  ${r.completed ? 'ok  ' : 'FAIL'} ${r.id.padEnd(32)}`,
      ),
  });
  process.stdout.write('\n');
  all.push(...rs);
  summaries.push(summarize(config.name, rs));
}

const out = flag('out') ?? 'eval-results';
mkdirSync(out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const meta = { source, models, date: new Date().toISOString() };
writeFileSync(
  join(out, `eval-${stamp}.json`),
  JSON.stringify({ meta, summaries, results: all }, null, 2),
);
const md = markdownReport(summaries, all, meta);
writeFileSync(join(out, `eval-${stamp}.md`), md);
console.log('\n' + md.split('## Definitions')[0]);
console.log(`written to ${join(out, `eval-${stamp}.{json,md}`)}`);
