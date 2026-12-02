import type { ScenarioResult } from './run.js';

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : 'n/a');
const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN;
};

/** Wilson 95% interval for a proportion: with this few scenarios, differences inside it are noise. */
export function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96,
    p = k / n,
    d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const CONTEXT = /undo|restore|reference|same thing|reverse|follow-up|recall|opposite/i;

export function summarize(results: ScenarioResult[]) {
  const groups = new Map<string, ScenarioResult[]>();
  for (const r of results.filter((x) => !x.error)) {
    const k = `${r.variant} · ${r.model}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.entries()].map(([name, rs]) => {
    const turns = rs
      .flatMap((r) => r.turns.map((t) => ({ ...t, scenario: r })))
      .filter((t) => t.record);
    const asserted = (f: (t: (typeof turns)[number]) => boolean | null) => {
      const xs = turns.map(f).filter((x): x is boolean => x !== null);
      return { k: xs.filter(Boolean).length, n: xs.length };
    };
    const completion = (set?: string) => {
      const xs = rs.filter((r) => !set || r.set === set);
      return { k: xs.filter((r) => r.passed).length, n: xs.length };
    };
    const ctxRuns = rs.filter((r) => CONTEXT.test(r.category));
    return {
      name,
      scenarios: rs.length,
      completion: completion(),
      dev: completion('dev'),
      heldout: completion('heldout'),
      intent: asserted((t) => t.score.intent),
      tool: asserted((t) => t.score.tool),
      args: asserted((t) => t.score.args),
      context: { k: ctxRuns.filter((r) => r.passed).length, n: ctxRuns.length },
      hallucination: { k: turns.filter((t) => t.score.hallucinated).length, n: turns.length },
      natural: mean(turns.map((t) => t.natural).filter((x): x is number => x !== null)),
      tokensPerTurn: mean(turns.map((t) => t.record.inputTokens + t.record.outputTokens)),
      inputPerCall: mean(
        turns
          .map((t) => (t.record.llmCalls ? t.record.inputTokens / t.record.llmCalls : NaN))
          .filter((x) => !Number.isNaN(x)),
      ),
      callsPerTurn: mean(turns.map((t) => t.record.llmCalls)),
      latencyP50: q(
        turns.map((t) => t.record.turnMs),
        0.5,
      ),
      latencyP95: q(
        turns.map((t) => t.record.turnMs),
        0.95,
      ),
      retries: turns.reduce((n, t) => n + t.record.retries, 0),
      unsupported: {
        k: turns.filter((t) => t.unsupported === true).length,
        n: turns.filter((t) => typeof t.unsupported === 'boolean').length,
      },
      // Ground truth is the judge and the outcome checks, never the heuristic being measured.
      falseRejection: (() => {
        const correct = turns.filter(
          (t) =>
            t.unsupported === false &&
            [t.score.intent, t.score.tool, t.score.args, t.score.reply].every((x) => x !== false),
        );
        return {
          k: correct.filter((t) => (t.record.checkerFlags?.length ?? 0) > 0).length,
          n: correct.length,
        };
      })(),
      discoveryPerTurn: mean(turns.map((t) => t.record.discoverySteps ?? 0)),
      waitedMs: turns.reduce((n, t) => n + (t.record.waitedMs ?? 0), 0),
      neurons: turns.reduce((n, t) => n + (t.record.neurons ?? 0), 0),
      providers: turns.reduce<Record<string, { calls: number; tokens: number }>>((all, t) => {
        for (const [name, p] of Object.entries(t.record.providers ?? {})) {
          const sum = (all[name] ??= { calls: 0, tokens: 0 });
          sum.calls += p.calls;
          sum.tokens += p.tokens;
        }
        return all;
      }, {}),
      totalTokens: turns.reduce((n, t) => n + t.record.inputTokens + t.record.outputTokens, 0),
    };
  });
}

// gpt-oss-120b's Cloudflare list rates, to express Groq usage in the same unit; a calculation, not a measurement
const NEURONS_PER_M = { input: 31_818, output: 68_182 };

/** What each variant spent and what its selector did, summed over its turns. */
export function efficiency(results: ScenarioResult[]) {
  const names = [...new Set(results.map((r) => `${r.variant} · ${r.model}`))];
  return names.map((name) => {
    const t = results
      .filter((r) => !r.error && `${r.variant} · ${r.model}` === name)
      .flatMap((r) => r.turns.map((x) => x.record));
    const sum = (f: (x: (typeof t)[number]) => number | undefined) =>
      t.reduce((n, x) => n + (f(x) ?? 0), 0);
    const picked = t.flatMap((x) => (x.selection ? [x.selection] : []));
    const input = sum((x) => x.inputTokens);
    const output = sum((x) => x.outputTokens);
    const active = t.map((x) => x.turnMs - (x.pacedMs ?? 0));
    return {
      name,
      turns: t.length,
      calls: sum((x) => x.llmCalls),
      input,
      cached: sum((x) => x.cachedInputTokens),
      output,
      neurons: Math.round((input * NEURONS_PER_M.input + output * NEURONS_PER_M.output) / 1e6),
      discovery: sum((x) => x.discoverySteps),
      rejections: sum((x) => x.rejections),
      retries: sum((x) => x.retries),
      activeP50: q(active, 0.5),
      activeTotal: active.reduce((a, b) => a + b, 0),
      paced: sum((x) => x.pacedMs),
      selections: picked.length,
      selectorFailures: picked.filter((s) => s.failure).length,
      notFree: picked.filter(
        (s) => !s.failure && (s.billingSource !== 'free' || (s.costUsd ?? 0) > 0),
      ).length,
      selectorP50: q(
        picked.map((s) => s.latencyMs),
        0.5,
      ),
    };
  });
}

export function markdown(
  results: ScenarioResult[],
  meta: { date: string; budget: number },
): string {
  const S = summarize(results);
  const f = (x: { k: number; n: number }) => (x.n ? `${pct(x.k, x.n)} (${x.k}/${x.n})` : 'n/a');
  const ci = (x: { k: number; n: number }) => {
    const [a, b] = wilson(x.k, x.n);
    return x.n ? `${(a * 100).toFixed(0)}–${(b * 100).toFixed(0)}%` : '';
  };
  const L = [
    '# Live agent evaluation',
    '',
    `Date ${meta.date}. Real models, the production run path (real MCP tools, real database, real history).`,
    `Scenarios are scored by outcomes in the database and the tools that actually ran; wording is judged only for naturalness and a few yes/no rubric questions (LLM judge: model-graded, so treat naturalness as indicative).`,
    '',
    '| Variant · model | Scenarios | Completion | 95% CI | Dev | Held-out | Intent | Tool sel. | Args | Context | Halluc. | Natural (1–5) |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...S.map(
      (s) =>
        `| ${s.name} | ${s.scenarios} | ${f(s.completion)} | ${ci(s.completion)} | ${f(s.dev)} | ${f(s.heldout)} | ${f(s.intent)} | ${f(s.tool)} | ${f(s.args)} | ${f(s.context)} | ${f(s.hallucination)} | ${Number.isNaN(s.natural) ? 'n/a' : s.natural.toFixed(2)} |`,
    ),
    '',
    '| Variant · model | Tokens / turn | Input tokens / LLM call | LLM calls / turn | Unsupported (judge) | Old checker false rejections | Turn latency p50 / p95 (s) | Retried calls | Total tokens | Discovery steps / turn | Waited on limits (s) |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...S.map(
      (s) =>
        `| ${s.name} | ${Math.round(s.tokensPerTurn)} | ${Math.round(s.inputPerCall)} | ${s.callsPerTurn.toFixed(1)} | ${f(s.unsupported)} | ${f(s.falseRejection)} | ${(s.latencyP50 / 1000).toFixed(1)} / ${(s.latencyP95 / 1000).toFixed(1)} | ${s.retries} | ${s.totalTokens} | ${s.discoveryPerTurn.toFixed(2)} | ${(s.waitedMs / 1000).toFixed(1)} |`,
    ),
    '',
    `Token budget for this run: ${meta.budget}. Small samples: differences inside the confidence intervals are not evidence.`,
    '',
    '## Daily budgets spent',
    '',
    '| Variant · model | Calls and tokens by provider | Cloudflare neurons |',
    '|---|---|---|',
    ...S.map(
      (s) =>
        `| ${s.name} | ${
          Object.entries(s.providers)
            .map(([n, p]) => `${n}: ${p.calls} calls, ${p.tokens} tokens`)
            .join('; ') || 'n/a'
        } | ${s.neurons} |`,
    ),
    '',
  ];
  const sec = (ms: number) => (Number.isNaN(ms) ? 'n/a' : (ms / 1000).toFixed(1));
  L.push(
    '## Efficiency (summed over turns)',
    '',
    '| Variant · model | Turns | Model calls | Input tokens | Cached input | Output tokens | 120B neurons (calculated) | Discovery steps | Provider rejections | Retries | Turn time p50 / total (s, without pacing) | Pacing (s) | Selector runs / failed / not free | Selector p50 (s) |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...efficiency(results).map(
      (e) =>
        `| ${e.name} | ${e.turns} | ${e.calls} | ${e.input} | ${e.cached} | ${e.output} | ${e.neurons} | ${e.discovery} | ${e.rejections} | ${e.retries} | ${sec(e.activeP50)} / ${sec(e.activeTotal)} | ${sec(e.paced)} | ${e.selections} / ${e.selectorFailures} / ${e.notFree} | ${sec(e.selectorP50)} |`,
    ),
    '',
  );
  const ids = [...new Set(results.map((r) => r.scenario))].sort();
  const cols = [...new Set(results.map((r) => `${r.variant} · ${r.model}`))];
  L.push(
    '## Per scenario (pass rate over repetitions)',
    '',
    `| Scenario | ${cols.join(' | ')} |`,
    `|---|${cols.map(() => '---').join('|')}|`,
  );
  for (const id of ids)
    L.push(
      `| ${id} | ${cols
        .map((c) => {
          const rs = results.filter(
            (r) => r.scenario === id && `${r.variant} · ${r.model}` === c && !r.error,
          );
          return rs.length ? `${rs.filter((r) => r.passed).length}/${rs.length}` : '–';
        })
        .join(' | ')} |`,
    );
  L.push('', '## Failures (first examples)', '');
  for (const r of results.filter((x) => !x.passed && !x.error).slice(0, 40))
    L.push(
      `- **${r.variant} · ${r.model}** \`${r.scenario}\`: ${
        r.turns
          .flatMap((t) => t.score.notes)
          .slice(0, 3)
          .join('; ') || 'judge rubric failed'
      }`,
    );
  const bad = results.filter((r) => r.error);
  if (bad.length)
    L.push(
      '',
      `## Harness errors (excluded): ${bad.length}`,
      ...bad.slice(0, 10).map((r) => `- \`${r.scenario}\` ${r.error}`),
    );
  return L.join('\n') + '\n';
}
