// What a set of selector cases would cost under each way of offering tools. A SIMULATION: sizes are measured from the
// real prompt and definitions (four characters to a token); the conversation size is assumed, the model is assumed to
// take one call per tool step, and one discovery call is assumed to find everything that is missing.
import {
  buildCatalog,
  defaultSystemPrompt,
  findToolsDef,
  fitToolCache,
  SELECTED_TOOLS_PROMPT,
  toolAreas,
  toolTokens,
  USE_TOOLS_DEF,
} from '@alfred/agent-core';
import type { LlmToolDef } from '@alfred/llm-provider';
import { defaultRegistry } from '@alfred/permissions';
import { CHAT_PERSONA, CHAT_STYLE } from '@alfred/task-engine';
import type { SelectorCase } from './selector-cases.js';

const tokens = (s: string) => Math.ceil(s.length / 4);
/** Memory, history, recent actions and references of a busy conversation (assumed). */
export const ASSUMED_CONTEXT = 1800;
/** What one finished step adds to the next call (assumed). */
const STEP = 120;
const CACHE_TOKENS = 1200;
/** Cloudflare GPT-OSS-120B input rate, neurons per million tokens. */
const NEURONS_PER_M = 31_818;

export function world(all: LlmToolDef[]) {
  const byName = new Map(all.map((d) => [d.name, d]));
  const always = all.filter((d) => defaultRegistry.get(d.name)!.alwaysOffered);
  const loadable = new Map(
    all.filter((d) => !defaultRegistry.get(d.name)!.alwaysOffered).map((d) => [d.name, d]),
  );
  const sum = (names: Iterable<string>) =>
    [...new Set(names)].reduce(
      (n, x) => n + (loadable.has(x) ? toolTokens(loadable.get(x)!) : 0),
      0,
    );
  const base = tokens(
    `${defaultSystemPrompt('Asia/Karachi', new Date(), CHAT_PERSONA)}\n\n${CHAT_STYLE}`,
  );
  const alwaysTokens = always.reduce((n, d) => n + toolTokens(d), 0);
  const fixed = {
    all: base,
    catalog: base + tokens(buildCatalog([...loadable.values()])) + toolTokens(USE_TOOLS_DEF),
    selected:
      base + tokens(SELECTED_TOOLS_PROMPT) + toolTokens(findToolsDef(toolAreas(byName.keys()))),
  };
  const cached = (k: SelectorCase) =>
    fitToolCache(k.recentTools ?? [], loadable, CACHE_TOKENS).map((t) => t.name);
  return { byName, loadable, sum, fixed, alwaysTokens, cached };
}
export type World = ReturnType<typeof world>;

export interface Architecture {
  name: string;
  prompt: 'all' | 'catalog' | 'selected';
  /** Definitions offered from the first call, beyond the always-offered ones. */
  offered: (k: SelectorCase, w: World) => string[];
  /** The part a selector chose, for precision and recall. Unset = this architecture selects nothing. */
  picked?: (k: SelectorCase, w: World) => string[];
}

const groups = (needs: string[] | undefined, w: World) =>
  // an always-offered tool is never missing
  (needs ?? []).map((n) => n.split('|')).filter((alts) => alts.every((n) => w.loadable.has(n)));
const met = (alts: string[], offered: Set<string>) => alts.some((n) => offered.has(n));
const quantity = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const ratio = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0);

export function simulate(arch: Architecture, cases: SelectorCase[], w: World) {
  let calls = 0;
  let input = 0;
  let discoveries = 0;
  let toolCases = 0;
  let covered = 0;
  let needed = 0;
  let found = 0;
  let picks = 0;
  let useful = 0;
  let quietCases = 0;
  let quiet = 0;
  const unneeded: number[] = [];
  const schema: number[] = [];
  for (const k of cases) {
    const offered = new Set(arch.offered(k, w));
    const first = groups(k.needs, w);
    const later = groups(k.later, w);
    if (arch.picked) {
      const p = arch.picked(k, w);
      const wanted = new Set([...first, ...later].flat());
      const right = p.filter((n) => wanted.has(n)).length;
      picks += p.length;
      useful += right;
      unneeded.push(p.length - right);
      const set = new Set(p);
      if (first.length) {
        toolCases++;
        needed += first.length;
        const hit = first.filter((a) => met(a, set)).length;
        found += hit;
        if (hit === first.length) covered++;
      } else if (!k.needs.length) {
        quietCases++;
        if (!p.length) quiet++;
      }
    }
    let done = 0;
    const call = () => {
      calls++;
      schema.push(w.sum(offered));
      input +=
        w.fixed[arch.prompt] + w.alwaysTokens + w.sum(offered) + ASSUMED_CONTEXT + done * STEP;
    };
    for (const [phase, wanted] of [first, later].entries()) {
      const missing = wanted.filter((a) => !met(a, offered));
      if (missing.length) {
        discoveries++;
        call();
        for (const alts of missing) offered.add(alts[0]!);
        done++;
      }
      for (let i = 0; i < (phase ? (k.later?.length ?? 0) : k.needs.length); i++) {
        call();
        done++;
      }
    }
    call(); // the answer
  }
  const precision = ratio(useful, picks);
  const recall = ratio(found, needed);
  return {
    name: arch.name,
    calls,
    inputTokens: input,
    neurons120b: Math.round((input * NEURONS_PER_M) / 1e6),
    discoveries,
    meanSchemaTokens: Math.round(quantity(schema)),
    ...(arch.picked
      ? {
          'precision %': precision,
          'recall %': recall,
          F1: precision + recall ? Math.round((2 * precision * recall) / (precision + recall)) : 0,
          covered: `${covered}/${toolCases}`,
          quiet: `${quiet}/${quietCases}`,
          unneeded: Number(quantity(unneeded).toFixed(1)),
        }
      : {}),
  };
}

const firstChoices = (k: SelectorCase) => k.needs.map((n) => n.split('|')[0]!);

/** A to C need no selector. "Oracle" picks exactly what is needed first: the most any selector could save. */
export const BASE_ARCHITECTURES: Architecture[] = [
  { name: 'A all schemas', prompt: 'all', offered: (_k, w) => [...w.loadable.keys()] },
  { name: 'B catalog', prompt: 'catalog', offered: () => [] },
  { name: 'C catalog + cache', prompt: 'catalog', offered: (k, w) => w.cached(k) },
];

/** A selector's architectures: alone (D, E) and with the conversation's cached tools (F). */
export const selectorArchitecture = (
  name: string,
  picked: (k: SelectorCase, w: World) => string[],
  reuse: boolean,
): Architecture => ({
  name,
  prompt: 'selected',
  picked,
  offered: (k, w) => [...picked(k, w), ...(reuse ? w.cached(k) : [])],
});

export const ORACLE = [
  selectorArchitecture('D selector, perfect', firstChoices, false),
  selectorArchitecture('F perfect + cache', firstChoices, true),
];
