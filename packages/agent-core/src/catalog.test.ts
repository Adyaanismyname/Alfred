import { describe, expect, it } from 'vitest';
import { fitToolCache, toolTokens, validCachedTools } from './catalog.js';

const def = (name: string, description = 'does a thing') => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
});
const defs = new Map(['a', 'b', 'c'].map((n) => [n, def(n)]));
const one = toolTokens(def('a'));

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
