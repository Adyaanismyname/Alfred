import { describe, expect, it } from 'vitest';
import { defaultRegistry } from '@alfred/permissions';
import {
  buildCatalog,
  fitToolCache,
  toolTokens,
  USE_TOOLS_DEF,
  validCachedTools,
} from './catalog.js';

const def = (name: string, description = 'does a thing') => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
});
const defs = new Map(['a', 'b', 'c'].map((n) => [n, def(n)]));
const one = toolTokens(def('a'));

describe('tool catalog', () => {
  const line = (name: string, description: string) =>
    buildCatalog([{ name, description }]).split('\n').at(-1)!;

  it('does not end a description at "e.g." or "i.e."', () => {
    expect(line('a', 'List programs (e.g. gh, i.e. GitHub): versions. More.')).toBe(
      '- a: List programs (e.g. gh, i.e. GitHub): versions.',
    );
  });

  it('keeps each line short: every request carries all of them', () => {
    expect(line('a', 'x'.repeat(300))).toHaveLength('- a: '.length + 100);
  });

  it('says that a listed tool is not yet callable, and never that loading is free', () => {
    const intro = buildCatalog([]);
    expect(intro).toMatch(/not a callable function/);
    expect(intro).toMatch(
      /Where an action needs their approval, calling its tool is what asks them/,
    );
    expect(`${intro} ${USE_TOOLS_DEF.description}`).not.toMatch(/free|cost nothing|All of these/i);
  });

  it('says in one line that GitHub can be looked into', () => {
    for (const name of ['cli_list', 'cli_execute'])
      expect(line(name, defaultRegistry.require(name).description)).toContain('GitHub');
    expect(line('cli_execute', defaultRegistry.require('cli_execute').description)).toContain(
      'commits',
    );
  });
});

describe('tool cache', () => {
  it('keeps the most recently used definitions that fit the budget', () => {
    expect(fitToolCache(['c', 'a', 'c', 'b'], defs, one * 2).map((t) => t.name)).toEqual([
      'c',
      'a',
    ]);
    expect(fitToolCache(['c', 'a'], defs, 0)).toEqual([]);
  });

  it('skips a definition too large for what is left, and keeps smaller older ones', () => {
    const big = new Map([...defs, ['big', def('big', 'x'.repeat(2_000))]]);
    expect(fitToolCache(['big', 'a'], big, one * 2).map((t) => t.name)).toEqual(['a']);
  });

  it('drops tools whose definition changed or that no longer exist', () => {
    const cache = fitToolCache(['a', 'b', 'c'], defs, 10_000);
    const now = new Map([
      ['a', def('a')],
      ['b', def('b', 'changed')],
    ]);
    expect(validCachedTools(cache, now).map((t) => t.name)).toEqual(['a']);
  });
});
