/**
 * The ways of offering tools compared offline: no model and no network. See tests/helpers/selection-sim.ts for what
 * is measured and what is assumed. The real selector is measured by tests/live/selector.eval.ts, and real chat models
 * by `pnpm eval:live` (variants catalog, catalog-cache, jev, jev-cache).
 *
 *   pnpm bench tests/bench/tool-selection.bench.ts
 */
import { describe, expect, it } from 'vitest';
import {
  buildCatalog,
  findToolsDef,
  searchTools,
  SELECTED_TOOLS_PROMPT,
  toolAreas,
  toolTokens,
  USE_TOOLS_DEF,
} from '@alfred/agent-core';
import { toolPurpose } from '@alfred/task-engine';
import { jevQuestion } from '../../apps/agent-worker/src/jev.js';
import { fullRegistry } from '../helpers/full-registry.js';
import {
  BASE_ARCHITECTURES,
  ORACLE,
  selectorArchitecture,
  simulate,
  world,
} from '../helpers/selection-sim.js';
import { SELECTOR_CASES, type SelectorCase } from '../helpers/selector-cases.js';

const tokens = (s: string) => Math.ceil(s.length / 4);

describe('tool preselection (offline)', () => {
  it('measures prompt sizes, compares architectures and checks local search', async () => {
    const all = await fullRegistry();
    const w = world(all);
    for (const k of SELECTOR_CASES)
      for (const need of [...k.needs, ...(k.later ?? [])])
        for (const name of need.split('|'))
          expect(w.byName.has(name), `${k.id}: ${name}`).toBe(true);
    const loadable = [...w.loadable.values()];
    console.table({
      'tool catalog': tokens(buildCatalog(loadable)),
      'note replacing the catalog': tokens(SELECTED_TOOLS_PROMPT),
      use_tools: toolTokens(USE_TOOLS_DEF),
      find_tools: toolTokens(findToolsDef(toolAreas(w.byName.keys()))),
      'always offered': w.alwaysTokens,
      [`all ${all.length} definitions`]: all.reduce((n, d) => n + toolTokens(d), 0),
      'selector questions (one request)': tokens(
        JSON.stringify(
          Object.fromEntries(
            loadable.map((d) => [
              d.name,
              jevQuestion({ name: d.name, description: toolPurpose(d.description) }),
            ]),
          ),
        ),
      ),
    });

    // E: the local baseline ranks tools against the conversation's own words. Evaluated only, never shipped as a
    // selector: it would be the keyword routing this project rules out.
    const local = (limit: number) => (k: SelectorCase) =>
      searchTools([...(k.recent ?? []).map((t) => t.text), k.message].join(' '), loadable, limit);
    const architectures = [
      ...BASE_ARCHITECTURES,
      ...ORACLE,
      ...[3, 5, 8].map((n) => selectorArchitecture(`E local BM25 top ${n}`, local(n), false)),
      selectorArchitecture('E local BM25 top 5 + cache', local(5), true),
    ];
    for (const [split, cases] of [
      ['all', SELECTOR_CASES],
      ['held-out', SELECTOR_CASES.filter((k) => k.held)],
    ] as const) {
      console.log(`\n${split}: ${cases.length} synthetic requests (SIMULATED)`);
      console.table(architectures.map((a) => simulate(a, cases, w)));
    }

    // find_tools: is each needed tool among the five returned?
    let needed = 0;
    let found = 0;
    const missed: string[] = [];
    for (const k of SELECTOR_CASES.filter((x) => x.query)) {
      const hits = searchTools(k.query!, all);
      for (const need of k.needs) {
        needed++;
        if (need.split('|').some((n) => hits.includes(n))) found++;
        else missed.push(`${k.id}: ${need}`);
      }
    }
    console.log(`find_tools recall@5: ${found}/${needed}\nmissed: ${missed.join(', ')}`);
    expect(found / needed).toBeGreaterThan(0.6);
  });
});
