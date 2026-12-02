import { FakeMoodle } from '../helpers/fake-moodle.js';
import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PrismaClient } from '@alfred/database';
import type { LlmProvider } from '@alfred/llm-provider';
import { resetDb } from '../helpers/db.js';
import { judgeScenario } from './judge.js';
import type { Scenario } from './scenarios.js';
import { scoreTurn, turnPassed, type TurnScore } from './score.js';
import { Stack, type TurnRecord } from './stack.js';
import { variantByName } from './variants.js';

export interface ScenarioResult {
  variant: string;
  model: string;
  scenario: string;
  set: string;
  category: string;
  rep: number;
  at: string;
  turns: Array<{
    record: TurnRecord;
    score: TurnScore;
    natural: number | null;
    /** The judge's verdict on factual support alone; null when the judge gave none. */
    unsupported: boolean | null;
    judgeOk: boolean | null;
    passed: boolean;
  }>;
  passed: boolean;
  /** The harness itself failed (not the agent): excluded from the numbers and reported. */
  error?: string;
}

const key = (r: Pick<ScenarioResult, 'variant' | 'model' | 'scenario' | 'rep'>) =>
  `${r.variant}|${r.model}|${r.scenario}|${r.rep}`;

export async function runScenario(o: {
  prisma: PrismaClient;
  llm: LlmProvider;
  /** Absent = naturalness, support and rubric questions are not graded. */
  judge?: LlmProvider;
  variant: string;
  model: string;
  scenario: Scenario;
  rep: number;
}): Promise<ScenarioResult> {
  const base = {
    variant: o.variant,
    model: o.model,
    scenario: o.scenario.id,
    set: o.scenario.set,
    category: o.scenario.category,
    rep: o.rep,
    at: new Date().toISOString(),
  };
  await resetDb(o.prisma);
  const stack = await Stack.create({
    prisma: o.prisma,
    llm: o.llm,
    variant: variantByName(o.variant),
    lms: o.scenario.lms ? new FakeMoodle() : undefined,
    cli: o.scenario.cli,
    gmail: o.scenario.gmail,
    coding: o.scenario.coding,
  });
  const paced = () => (o.llm as { waitedMs?: number }).waitedMs ?? 0;
  const records: Array<{ record: TurnRecord; score: TurnScore }> = [];
  try {
    await o.scenario.setup?.(stack);
    let history = '';
    let writes = 0;
    for (const turn of o.scenario.turns) {
      await turn.before?.(stack);
      const before = paced();
      const record = await stack.say(turn.say);
      record.pacedMs = paced() - before;
      const score = await scoreTurn(o.prisma, turn.expect, record, history, writes);
      writes += record.toolCalls.filter(
        (c) => c.status === 'SUCCEEDED' && c.tool !== 'util_calculate',
      ).length;
      history += `\n${turn.say}\n${record.reply ?? ''}`;
      records.push({ record, score });
    }
    // a run the provider cut short says nothing about the variant: left out of the numbers and run again next time
    const cut = records.find((r) =>
      /llm_(rate_limit|timeout|server|connection)|maxDurationMs/.test(r.record.failure ?? ''),
    );
    if (cut) throw new Error(`not finished: ${cut.record.failure}`);
    const questions = o.scenario.turns.map((t) => t.expect.judge ?? []);
    let judged: Awaited<ReturnType<typeof judgeScenario>> = [];
    try {
      judged = o.judge
        ? await judgeScenario(
            o.judge,
            records.map((r, i) => ({ t: r.record, questions: questions[i]! })),
          )
        : records.map(() => ({ natural: null, unsupported: false, rubric: [] }));
    } catch {
      /* a failed judge leaves naturalness unscored; rubric questions then count as failed */
      judged = records.map((_, i) => ({
        natural: null,
        unsupported: false,
        rubric: questions[i]!.map(() => false),
      }));
    }
    const turns = records.map((r, i) => {
      const j = judged[i]!;
      const judgeOk = o.judge && questions[i]!.length ? j.rubric.every(Boolean) : null;
      // hallucination = the deterministic checks OR the judge saw a claim the tools do not support
      const score =
        j.unsupported && !r.score.hallucinated
          ? {
              ...r.score,
              hallucinated: true,
              notes: [...r.score.notes, 'judge: reply claims something the tools do not support'],
            }
          : r.score;
      return {
        ...r,
        score,
        natural: j.natural,
        unsupported: j.natural === null ? null : j.unsupported,
        judgeOk,
        passed: turnPassed(score, judgeOk),
      };
    });
    return { ...base, turns, passed: turns.every((t) => t.passed) };
  } catch (e) {
    return {
      ...base,
      turns: [],
      passed: false,
      error: e instanceof Error ? e.message.slice(0, 300) : String(e),
    };
  } finally {
    await stack.shutdown();
  }
}

export interface MatrixOptions {
  prisma: PrismaClient;
  /** model label -> provider (already paced). */
  models: Record<string, { llm: LlmProvider; tokens: () => number }>;
  judge?: LlmProvider;
  variants: string[];
  scenarios: Scenario[];
  reps: number;
  /** Stop starting new scenarios once this many tokens have been spent in total. */
  tokenBudget: number;
  outFile: string;
  log: (m: string) => void;
}

/** Runs every (variant, model, scenario, rep) not already in the results file. Resumable: re-run to continue. */
export async function runMatrix(o: MatrixOptions): Promise<ScenarioResult[]> {
  mkdirSync(dirname(o.outFile), { recursive: true });
  const done = new Map<string, ScenarioResult>();
  if (existsSync(o.outFile))
    for (const line of readFileSync(o.outFile, 'utf8').split('\n').filter(Boolean)) {
      const r = JSON.parse(line) as ScenarioResult;
      if (!r.error) done.set(key(r), r);
    }
  const spent = () => Object.values(o.models).reduce((n, m) => n + m.tokens(), 0);
  let skippedForBudget = 0;
  for (const rep of Array.from({ length: o.reps }, (_, i) => i + 1))
    for (const [i, sc] of o.scenarios.entries())
      // every other scenario runs the variants backwards, so none always inherits a warm prompt cache
      for (const variant of i % 2 ? [...o.variants].reverse() : o.variants)
        for (const [model, m] of Object.entries(o.models)) {
          const k = key({ variant, model, scenario: sc.id, rep });
          if (done.has(k)) continue;
          if (spent() >= o.tokenBudget) {
            skippedForBudget++;
            continue;
          }
          o.log(`${variant} / ${model} / ${sc.id} #${rep}`);
          const r = await runScenario({
            prisma: o.prisma,
            llm: m.llm,
            judge: o.judge,
            variant,
            model,
            scenario: sc,
            rep,
          });
          appendFileSync(o.outFile, JSON.stringify(r) + '\n');
          if (!r.error) done.set(k, r);
          o.log(
            `  ${
              r.error
                ? `HARNESS ERROR ${r.error}`
                : r.passed
                  ? 'pass'
                  : `FAIL ${r.turns
                      .flatMap((t) => t.score.notes)
                      .slice(0, 2)
                      .join(' | ')}`
            }  (tokens so far ${spent()})`,
          );
        }
  if (skippedForBudget)
    o.log(
      `token budget of ${o.tokenBudget} reached: ${skippedForBudget} runs not started. Re-run to continue (results are kept).`,
    );
  return [...done.values()];
}
