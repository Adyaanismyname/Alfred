import type { LlmToolDef } from '@alfred/llm-provider';

export const USE_TOOLS = 'use_tools';

/** In catalog mode this is the only tool offered up front; it loads the full definition of the named tools. */
export const USE_TOOLS_DEF: LlmToolDef = {
  name: USE_TOOLS,
  description:
    "Load the full definitions of tools from your tool catalog so that you can call them. Load every tool you intend to use (in one call) before using it. Loading is free and needs nobody's permission; unused tools just cost nothing.",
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
    const s = d.split(/(?<=[.!?])\s/)[0] ?? d;
    return s.length > 140 ? s.slice(0, 137) + '...' : s;
  };
  return [
    'YOUR TOOLS (catalog). All of these are available to you: load what you need with use_tools and then call it, without asking the owner first. Where an action needs their approval, calling its tool is what asks them.',
    ...tools.map((t) => `- ${t.name}: ${first(t.description)}`),
  ].join('\n');
}
