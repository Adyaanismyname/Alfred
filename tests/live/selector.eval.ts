import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pickTools, selectionContext, toolTokens, type ToolSelection } from '@alfred/agent-core';
import { defaultRegistry } from '@alfred/permissions';
import { toolPurpose } from '@alfred/task-engine';
import { JevSelector } from '../../apps/agent-worker/src/jev.js';
import { fullRegistry } from '../helpers/full-registry.js';
import {
  BASE_ARCHITECTURES,
  selectorArchitecture,
  simulate,
  world,
} from '../helpers/selection-sim.js';
import { SELECTOR_CASES, type SelectorCase } from '../helpers/selector-cases.js';

/**
 * Real selector calls on synthetic requests only, over every real tool definition, then every threshold is judged on
 * the same scores. Nothing of the owner's is sent. One request per case; only the free model is accepted.
 *   OPENCODE_API_KEY=... TOOL_SELECTOR_MODEL=jev-1.13-free pnpm eval:selector
 * Optional: TOOL_SELECTOR_URL, EVAL_PAUSE_MS (default 1000). Writes eval-results/selector.md and .json.
 * Choose a threshold on the dev half, then confirm it on the held-out half.
 */
const env = process.env;
const enabled = Boolean(env.EVAL_SELECTOR);
const BUDGET = 1500;
const MAX_TOOLS = 8;

const quantile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

describe.skipIf(!enabled)('tool selector (live, synthetic data)', () => {
  it('scores every case and compares thresholds', async () => {
    const apiKey = env.OPENCODE_API_KEY;
    const model = env.TOOL_SELECTOR_MODEL;
    if (!apiKey || !model?.endsWith('-free'))
      throw new Error('set OPENCODE_API_KEY and a TOOL_SELECTOR_MODEL ending in -free');
    const all = await fullRegistry();
    const defs = new Map(
      all.filter((d) => !defaultRegistry.get(d.name)!.alwaysOffered).map((d) => [d.name, d]),
    );
    const candidates = [...defs.values()].map((d) => ({
      name: d.name,
      description: toolPurpose(d.description),
    }));
    const selector = new JevSelector({
      url: env.TOOL_SELECTOR_URL ?? 'https://opencode.ai/inference/systemone/v1/systemone',
      apiKey,
      model,
      timeoutMs: 10_000,
    });

    const runs: Array<{
      k: SelectorCase;
      split: 'dev' | 'held-out';
      r?: ToolSelection;
      error?: string;
    }> = [];
    for (const k of SELECTOR_CASES) {
      const context = selectionContext(
        [
          ...(k.recent ?? []).map((t) => ({ role: t.role, content: t.text })),
          { role: 'user', content: k.message },
        ],
        k.recentTools,
      )!;
      const split = k.held ? 'held-out' : 'dev';
      try {
        runs.push({ k, split, r: await selector.selectTools(context, candidates) });
      } catch (e) {
        runs.push({ k, split, error: e instanceof Error ? e.message : String(e) });
      }
      await new Promise((r) => setTimeout(r, Number(env.EVAL_PAUSE_MS ?? 1000)));
    }

    const ok = runs.filter((x) => x.r);
    const lines = [
      `# Tool selector evaluation (${model}, ${new Date().toISOString()})`,
      '',
      `${ok.length}/${runs.length} requests answered. ${candidates.length} candidates. Budget ${BUDGET} tokens, at most ${MAX_TOOLS} tools.`,
      `Latency p50 ${quantile(
        ok.map((x) => x.r!.latencyMs),
        0.5,
      )} ms, p95 ${quantile(
        ok.map((x) => x.r!.latencyMs),
        0.95,
      )} ms.`,
      `Selector tokens per request: input ${Math.round(mean(ok.map((x) => x.r!.inputTokens ?? 0)))}, output ${Math.round(mean(ok.map((x) => x.r!.outputTokens ?? 0)))}.`,
      ...[...new Set(runs.flatMap((x) => (x.error ? [x.error] : [])))].map(
        (e) => `Error seen: ${e}`,
      ),
      '',
      'Covered = every needed tool picked. Quiet = a request needing no tool got none.',
      '',
      '| split | threshold | covered | needed tools found | quiet | picked tokens (mean) | unneeded tools (mean) |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const split of ['dev', 'held-out'] as const)
      for (const threshold of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
        let covered = 0;
        let toolCases = 0;
        let found = 0;
        let needed = 0;
        let quiet = 0;
        let quietCases = 0;
        const cost: number[] = [];
        const extra: number[] = [];
        for (const { k, r } of ok.filter((x) => x.split === split)) {
          const picked = pickTools(r!.scores, defs, {
            threshold,
            budgetTokens: BUDGET,
            maxTools: MAX_TOOLS,
          });
          const wanted = k.needs
            .map((n) => n.split('|'))
            .filter((alts) => alts.some((n) => defs.has(n)));
          const hit = wanted.filter((alts) => alts.some((n) => picked.includes(n))).length;
          if (wanted.length) {
            toolCases++;
            needed += wanted.length;
            found += hit;
            if (hit === wanted.length) covered++;
          } else if (!k.needs.length) {
            quietCases++;
            if (!picked.length) quiet++;
          }
          cost.push(picked.reduce((n, name) => n + toolTokens(defs.get(name)!), 0));
          extra.push(picked.filter((n) => !k.needs.some((x) => x.split('|').includes(n))).length);
        }
        lines.push(
          `| ${split} | ${threshold} | ${covered}/${toolCases} | ${found}/${needed} | ${quiet}/${quietCases} | ${Math.round(mean(cost))} | ${mean(extra).toFixed(1)} |`,
        );
      }
    // ways of turning the same scores into a choice, and what each architecture would then cost (simulated)
    const strategies: Array<[string, (scores: Record<string, number>) => string[]]> = [];
    const pick = (
      scores: Record<string, number>,
      threshold: number,
      maxTools: number,
      budgetTokens = BUDGET,
    ) => pickTools(scores, defs, { threshold, maxTools, budgetTokens });
    for (const t of [0.2, 0.35, 0.5, 0.65])
      strategies.push([`threshold ${t}`, (s) => pick(s, t, MAX_TOOLS)]);
    for (const n of [3, 5, 8]) strategies.push([`top ${n}`, (s) => pick(s, 0, n)]);
    for (const t of [0.2, 0.5])
      for (const b of [800, 2500])
        strategies.push([`threshold ${t}, budget ${b}`, (s) => pick(s, t, 30, b)]);
    // adaptive: everything within half of the best score, but nothing the selector thinks unlikely
    strategies.push([
      'adaptive (half of best, at least 0.15)',
      (s) => pick(s, Math.max(0.15, 0.5 * Math.max(0, ...Object.values(s))), MAX_TOOLS),
    ]);
    const w = world(all);
    for (const split of ['dev', 'held-out'] as const) {
      const set = ok.filter((x) => x.split === split);
      const scoresOf = new Map(set.map((x) => [x.k.id, x.r!.scores]));
      const rows = [
        ...BASE_ARCHITECTURES,
        ...strategies.flatMap(([name, choose]) =>
          [false, true].map((reuse) =>
            selectorArchitecture(
              `${reuse ? 'F' : 'D'} ${name}`,
              (k) => choose(scoresOf.get(k.id)!),
              reuse,
            ),
          ),
        ),
      ].map((a) =>
        simulate(
          a,
          set.map((x) => x.k),
          w,
        ),
      );
      const keys = [
        'name',
        'calls',
        'inputTokens',
        'neurons120b',
        'discoveries',
        'recall %',
        'precision %',
        'F1',
        'covered',
        'quiet',
        'unneeded',
      ] as const;
      lines.push(
        '',
        `## Architectures on ${split} (selection measured, workflow simulated)`,
        '',
        `| ${keys.join(' | ')} |`,
        `| ${keys.map(() => '---').join(' | ')} |`,
        ...rows.map(
          (r) => `| ${keys.map((k) => (r as Record<string, unknown>)[k] ?? '').join(' | ')} |`,
        ),
      );
    }
    mkdirSync('eval-results', { recursive: true });
    writeFileSync('eval-results/selector.md', `${lines.join('\n')}\n`);
    writeFileSync(
      'eval-results/selector.json',
      JSON.stringify(
        runs.map((x) => ({ id: x.k.id, split: x.split, needs: x.k.needs, ...x.r, error: x.error })),
        null,
        1,
      ),
    );
    console.log(lines.join('\n'));
    expect(ok.length).toBeGreaterThan(0);
  });
});
