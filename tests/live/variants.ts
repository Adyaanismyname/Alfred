/**
 * Architecture variants measured against the same scenarios. Each differs from the previous one by ONE idea, so a
 * change in the numbers can be attributed. `baseline` is the architecture as shipped when the audit began, except that
 * the keyword-based tool routing (added shortly before) is already gone.
 */
export interface Variant {
  name: string;
  description: string;
  toolMode: 'all' | 'catalog';
  recentActions: boolean;
  prompt: 'legacy' | 'minimal';
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Catalog mode: tokens of definitions kept between turns. Unset = none, as before the cache existed. */
  toolCacheTokens?: number;
  /** Ids from earlier turns in the model's context. Unset = none, as before they existed. */
  references?: boolean;
  /** Jev picks each run's tools (needs OPENCODE_API_KEY and TOOL_SELECTOR_MODEL); scenarios hold synthetic data only. */
  selector?: boolean;
  /** Tools withheld from this variant so it matches the architecture it stands for (action_history is new). */
  hideTools?: string[];
}

const NEW_TOOLS = ['action_history'];

export const VARIANTS: Variant[] = [
  {
    name: 'baseline',
    description: 'all tools, rule-heavy prompt, history = final text only',
    toolMode: 'all',
    recentActions: false,
    prompt: 'legacy',
    hideTools: NEW_TOOLS,
  },
  {
    name: 'minimal-prompt',
    description: 'baseline + principle-based prompt instead of special-case rules',
    toolMode: 'all',
    recentActions: false,
    prompt: 'minimal',
    hideTools: NEW_TOOLS,
  },
  {
    name: 'context',
    description: 'minimal-prompt + recent actions in context + action_history tool',
    toolMode: 'all',
    recentActions: true,
    prompt: 'minimal',
  },
  {
    name: 'catalog',
    description: 'context + tool catalog with on-demand loading instead of all schemas up front',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
  },
  {
    name: 'catalog-cache',
    description: 'catalog + tool definitions and ids carried over between turns of a conversation',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
    toolCacheTokens: 1500,
    references: true,
  },
  {
    name: 'jev',
    description:
      'catalog + Jev picks the tools; no catalog in the prompt; nothing carried between turns',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
    references: true,
    selector: true,
  },
  {
    name: 'jev-cache',
    description: 'jev + tool definitions carried over between turns of a conversation',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
    toolCacheTokens: 1500,
    references: true,
    selector: true,
  },
  {
    name: 'context-effort-low',
    description: 'context with reasoning_effort=low',
    toolMode: 'all',
    recentActions: true,
    prompt: 'minimal',
    reasoningEffort: 'low',
  },
  {
    name: 'context-effort-high',
    description: 'context with reasoning_effort=high',
    toolMode: 'all',
    recentActions: true,
    prompt: 'minimal',
    reasoningEffort: 'high',
  },
];

export const variantByName = (n: string) => {
  const v = VARIANTS.find((x) => x.name === n);
  if (!v)
    throw new Error(
      `unknown variant "${n}"; choose from ${VARIANTS.map((x) => x.name).join(', ')}`,
    );
  return v;
};
