import { createHash } from 'node:crypto';
import type { LlmToolDef } from '@alfred/llm-provider';
import { canonicalJson } from '@alfred/permissions';

export const USE_TOOLS = 'use_tools';

/** In catalog mode this is the only tool offered up front; it loads the full definition of the named tools. */
export const USE_TOOLS_DEF: LlmToolDef = {
  name: USE_TOOLS,
  description:
    "Load the full definitions of tools from your tool catalog so that you can call them. Load every tool you intend to use, in one call, before using it. It needs nobody's permission.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['names'],
    properties: { names: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } } },
  },
};

/** One line per tool: enough for the model to know a capability exists and to decide to load it. */
export function buildCatalog(tools: Array<{ name: string; description: string }>): string {
  const first = (d: string) => {
    // "e.g." and "i.e." do not end a sentence: cutting there dropped what the tool is for
    const s = d.split(/(?<=[.!?])(?<!\be\.g\.|\bi\.e\.)\s/)[0] ?? d;
    return s.length > 100 ? s.slice(0, 97) + '...' : s;
  };
  return [
    'TOOL DISCOVERY',
    'The catalog below lists capabilities you can load. A catalog entry is not a callable function: only call functions whose full definitions are provided in the current request.',
    'To use any other capability, call use_tools with its name first (you may load several in one call), then call it normally without asking the owner. Where an action needs their approval, calling its tool is what asks them.',
    'Use tools when they are useful or necessary. Simple conversation, general knowledge and straightforward reasoning need no tool calls.',
    ...tools.map((t) => `- ${t.name}: ${first(t.description)}`),
  ].join('\n');
}

/** A tool definition loaded earlier in a conversation. The hash is of the definition it was loaded with. */
export interface CachedTool {
  name: string;
  hash: string;
}

export const toolHash = (d: LlmToolDef) =>
  createHash('sha256').update(canonicalJson(d)).digest('hex').slice(0, 16);

/** Rough prompt cost of offering a definition (about four characters to a token). */
export const toolTokens = (d: LlmToolDef) => Math.ceil(JSON.stringify(d).length / 4);

/**
 * The definitions worth offering again: `names` is most recently used first, and what does not fit the token budget
 * is dropped, oldest first in effect. Only definitions that exist now are kept.
 */
export function fitToolCache(
  names: Iterable<string>,
  defs: ReadonlyMap<string, LlmToolDef>,
  budgetTokens: number,
): CachedTool[] {
  const out: CachedTool[] = [];
  let used = 0;
  for (const name of new Set(names)) {
    const d = defs.get(name);
    if (!d || used + toolTokens(d) > budgetTokens) continue;
    used += toolTokens(d);
    out.push({ name, hash: toolHash(d) });
  }
  return out;
}

/** Cached entries whose definition is unchanged. A changed or removed tool must be discovered afresh. */
export const validCachedTools = (
  cache: readonly CachedTool[],
  defs: ReadonlyMap<string, LlmToolDef>,
) =>
  cache.filter((c) => {
    const d = defs.get(c.name);
    return d !== undefined && toolHash(d) === c.hash;
  });
