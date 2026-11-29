/**
 * Architecture variants measured against the same scenarios. Each differs from the previous one by ONE idea, so a
 * change in the numbers can be attributed. `baseline` is the architecture as shipped when the audit began, except that
 * the keyword-based tool routing (added shortly before) is already gone.
 */
export interface Variant {
  name: string;
  description: string;
  answerMode: 'structured' | 'natural';
  toolMode: 'all' | 'catalog';
  recentActions: boolean;
  prompt: 'legacy' | 'minimal';
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Catalog mode: tokens of definitions kept between turns. Unset = none, as before the cache existed. */
  toolCacheTokens?: number;
  /** Ids from earlier turns in the model's context. Unset = none, as before they existed. */
  references?: boolean;
  /** Tools withheld from this variant so it matches the architecture it stands for (action_history is new). */
  hideTools?: string[];
}

const NEW_TOOLS = ['action_history'];

export const VARIANTS: Variant[] = [
  {
    name: 'baseline',
    description: 'submit_answer, all tools, rule-heavy prompt, history = final text only',
    answerMode: 'structured',
    toolMode: 'all',
    recentActions: false,
    prompt: 'legacy',
    hideTools: NEW_TOOLS,
  },
  {
    name: 'natural',
    description: 'baseline + ordinary prose replies (same checks, no submit_answer)',
    answerMode: 'natural',
    toolMode: 'all',
    recentActions: false,
    prompt: 'legacy',
    hideTools: NEW_TOOLS,
  },
  {
    name: 'minimal-prompt',
    description: 'natural + principle-based prompt instead of special-case rules',
    answerMode: 'natural',
    toolMode: 'all',
    recentActions: false,
    prompt: 'minimal',
    hideTools: NEW_TOOLS,
  },
  {
    name: 'context',
    description: 'minimal-prompt + recent actions in context + action_history tool',
    answerMode: 'natural',
    toolMode: 'all',
    recentActions: true,
    prompt: 'minimal',
  },
  {
    name: 'catalog',
    description: 'context + tool catalog with on-demand loading instead of all schemas up front',
    answerMode: 'natural',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
  },
  {
    name: 'catalog-cache',
    description: 'catalog + tool definitions and ids carried over between turns of a conversation',
    answerMode: 'natural',
    toolMode: 'catalog',
    recentActions: true,
    prompt: 'minimal',
    toolCacheTokens: 1500,
    references: true,
  },
  {
    name: 'context-effort-low',
    description: 'context with reasoning_effort=low',
    answerMode: 'natural',
    toolMode: 'all',
    recentActions: true,
    prompt: 'minimal',
    reasoningEffort: 'low',
  },
  {
    name: 'context-effort-high',
    description: 'context with reasoning_effort=high',
    answerMode: 'natural',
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
