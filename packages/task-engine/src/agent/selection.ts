// Asking the tool selector about one run. It never fails a run: whatever goes wrong, the run is assembled the way it
// would have been without a selector.
import {
  pickTools,
  SelectorSwitchedOff,
  toolTokens,
  type SelectionContext,
  type SelectionPolicy,
  type ToolSelector,
} from '@alfred/agent-core';
import type { ToolGateway } from '@alfred/agent-core';
import type { LlmToolDef } from '@alfred/llm-provider';
import type { ToolPolicyRegistry } from '@alfred/permissions';

export interface ToolSelectionSetup {
  /** 'shadow' records what would have been picked and changes nothing. */
  mode: 'shadow' | 'on';
  selector: ToolSelector;
  policy: SelectionPolicy;
}

/** Stored on the run, so a resumed run is offered the same tools. Holds no message text. */
export interface RunSelection {
  mode: 'shadow' | 'on';
  tools: string[];
  /** Every candidate the selector gave at least a small chance, for choosing a threshold from real runs. */
  scores?: Record<string, number>;
  candidates?: number;
  /** Estimated tokens of the picked definitions. */
  toolTokens?: number;
  model?: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  billingSource?: string;
  failure?: string;
  /** The selector showed a sign of charging and switched itself off. */
  switchedOff?: boolean;
}

export const selectionApplies = (s: RunSelection | null | undefined) =>
  s?.mode === 'on' && !s.failure;

/** The first sentence says what a tool is for; the rest is how to call it, which a selector does not need. */
export const toolPurpose = (d: string) =>
  (d.split(/(?<=[.!?])(?<!\be\.g\.|\bi\.e\.)\s/)[0] ?? d).slice(0, 200);

export async function selectForRun(
  setup: ToolSelectionSetup,
  context: SelectionContext,
  tools: ToolGateway,
  registry: ToolPolicyRegistry,
  signal?: AbortSignal,
): Promise<RunSelection> {
  const started = Date.now();
  try {
    const defs = new Map<string, LlmToolDef>();
    for (const t of await tools.listTools()) {
      const p = registry.get(t.name);
      // the same tools the agent loop can offer, less those it always does
      if (p && p.risk !== 'restricted' && !p.alwaysOffered)
        defs.set(t.name, {
          name: t.name,
          description: p.description,
          parameters: t.inputSchema,
        });
    }
    const r = await setup.selector.selectTools(
      context,
      [...defs.values()].map((d) => ({ name: d.name, description: toolPurpose(d.description) })),
      signal,
    );
    const picked = pickTools(r.scores, defs, setup.policy);
    return {
      mode: setup.mode,
      tools: picked,
      scores: Object.fromEntries(Object.entries(r.scores).filter(([, s]) => s >= 0.05)),
      candidates: defs.size,
      toolTokens: picked.reduce((n, name) => n + toolTokens(defs.get(name)!), 0),
      model: r.model,
      latencyMs: Date.now() - started,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
      billingSource: r.billingSource,
    };
  } catch (e) {
    return {
      mode: setup.mode,
      tools: [],
      latencyMs: Date.now() - started,
      failure: (e instanceof Error ? e.message : 'selection failed').slice(0, 200),
      ...(e instanceof SelectorSwitchedOff ? { switchedOff: true } : {}),
    };
  }
}
