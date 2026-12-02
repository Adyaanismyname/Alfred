// Jev, TypeSafe's decision model, as Alfred's tool selector, through OpenCode's System One endpoint. It answers one
// yes/no question per tool in a single request (docs/TOOL_SELECTION.md). Only the free model is ever used: a reply
// that shows a charge, a different model or another billing source switches the selector off.
import {
  SelectorSwitchedOff,
  type SelectionContext,
  type ToolCandidate,
  type ToolSelection,
  type ToolSelector,
} from '@alfred/agent-core';
import type { ToolSelectorEnv } from '@alfred/config';
import type { Logger } from '@alfred/observability';
import type { ToolSelectionSetup } from '@alfred/task-engine';

export interface JevOptions {
  url: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** Most requests in one UTC day (counted per worker process, from its start). */
  dailyRequests?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

/** After this many failures in a row it is left alone for a minute, doubling to at most 15. */
const FAILURES_BEFORE_PAUSE = 3;
const PAUSE_FIRST_MS = 60_000;
const PAUSE_MAX_MS = 15 * 60_000;

export function jevState(c: SelectionContext): string {
  return [
    `Latest message from the user:\n${c.message}`,
    c.recent.length
      ? `Earlier in the conversation, oldest first:\n${c.recent.map((t) => `${t.role}: ${t.text}`).join('\n')}`
      : '',
    c.recentTools.length ? `Tools used recently: ${c.recentTools.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Question ids are not shown to the model, so the instructions name the tool. */
export const jevQuestion = (c: ToolCandidate) => ({
  type: 'noul' as const,
  instructions: `Will the assistant need the tool "${c.name}" to do what the latest message asks, either as the first step or a later one? The tool: ${c.description}`,
});

interface JevResponse {
  model?: unknown;
  answers?: Record<string, { type?: unknown; noul?: unknown }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cost?: number;
    opencode?: { billing_source?: string };
  };
}

export class JevSelector implements ToolSelector {
  private failures = 0;
  private pausedUntil = 0;
  private stopped: string | undefined;
  private day = '';
  private sentToday = 0;

  constructor(private readonly o: JevOptions) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  async selectTools(
    context: SelectionContext,
    candidates: ToolCandidate[],
    signal?: AbortSignal,
  ): Promise<ToolSelection> {
    if (this.stopped) throw new Error(`selector stays off: ${this.stopped}`);
    if (this.now() < this.pausedUntil) throw new Error('selector paused after repeated failures');
    const started = this.now();
    const today = new Date(started).toISOString().slice(0, 10);
    if (today !== this.day) [this.day, this.sentToday] = [today, 0];
    if (this.sentToday >= (this.o.dailyRequests ?? Infinity))
      throw new Error('selector daily request limit reached');
    this.sentToday++;
    try {
      const timeout = AbortSignal.timeout(this.o.timeoutMs);
      const res = await (this.o.fetch ?? fetch)(this.o.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.o.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.o.model,
          state: jevState(context),
          questions: Object.fromEntries(candidates.map((c) => [c.name, jevQuestion(c)])),
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      });
      // The body of an error is never repeated: it can echo the request.
      if (!res.ok) throw new Error(`selector HTTP ${res.status}`);
      const json = (await res.json()) as JevResponse;
      this.refuseUnlessFree(json);
      const scores: Record<string, number> = {};
      for (const c of candidates) {
        const a = json.answers?.[c.name];
        if (a?.type !== 'noul' || typeof a.noul !== 'number' || !(a.noul >= 0 && a.noul <= 1))
          throw new Error('selector reply is missing a valid score');
        scores[c.name] = a.noul;
      }
      this.failures = 0;
      return {
        scores,
        model: this.o.model,
        latencyMs: this.now() - started,
        inputTokens: json.usage?.input_tokens,
        outputTokens: json.usage?.output_tokens,
        costUsd: json.usage?.cost,
        billingSource: json.usage?.opencode?.billing_source,
      };
    } catch (e) {
      // a run that was cancelled says nothing about the service
      if (!signal?.aborted && ++this.failures >= FAILURES_BEFORE_PAUSE)
        this.pausedUntil =
          this.now() +
          Math.min(PAUSE_FIRST_MS * 2 ** (this.failures - FAILURES_BEFORE_PAUSE), PAUSE_MAX_MS);
      throw e;
    }
  }

  private refuseUnlessFree(r: JevResponse) {
    const billed = r.usage?.cost ?? 0;
    const source = r.usage?.opencode?.billing_source;
    const why =
      r.model !== this.o.model
        ? 'another model answered'
        : billed > 0
          ? 'a reply reported a cost'
          : source !== 'free'
            ? 'a reply was not reported as free'
            : undefined;
    if (!why) return;
    this.stopped = why;
    throw new SelectorSwitchedOff(`selector switched off: ${why}`);
  }
}

/**
 * The selector the settings ask for, or none. A setting that is missing or unsafe switches selection off with a
 * warning instead of stopping the worker: Alfred runs the same without it.
 */
export function createToolSelection(
  env: ToolSelectorEnv,
  log: Logger,
  o: { switchedOffBefore?: boolean; fetch?: typeof fetch } = {},
): ToolSelectionSetup | undefined {
  if (env.TOOL_SELECTOR === 'off') return undefined;
  const off = (why: string) => {
    log.warn(`tool selector is off: ${why}`);
    return undefined;
  };
  if (!env.TOOL_SELECTOR_ALLOW_PRIVATE_DATA)
    return off(
      'it sends your messages to OpenCode and TypeSafe. Set TOOL_SELECTOR_ALLOW_PRIVATE_DATA=true to allow that',
    );
  if (!env.OPENCODE_API_KEY) return off('OPENCODE_API_KEY is not set');
  if (!env.TOOL_SELECTOR_MODEL) return off('TOOL_SELECTOR_MODEL is not set');
  // only ever a free model, whatever else is configured
  if (!env.TOOL_SELECTOR_MODEL.endsWith('-free'))
    return off('only a model whose id ends in -free is accepted');
  if (o.switchedOffBefore)
    return off(
      'it once reported a charge, another model or non-free billing. Check your OpenCode usage, then set TOOL_SELECTOR_ACKNOWLEDGED to the current time',
    );
  return {
    mode: env.TOOL_SELECTOR,
    selector: new JevSelector({
      url: env.TOOL_SELECTOR_URL,
      apiKey: env.OPENCODE_API_KEY,
      model: env.TOOL_SELECTOR_MODEL,
      timeoutMs: env.TOOL_SELECTOR_TIMEOUT_MS,
      dailyRequests: env.TOOL_SELECTOR_DAILY_REQUESTS,
      fetch: o.fetch,
    }),
    policy: {
      threshold: env.TOOL_SELECTOR_THRESHOLD,
      budgetTokens: env.TOOL_SELECTOR_BUDGET_TOKENS,
      maxTools: env.TOOL_SELECTOR_MAX_TOOLS,
    },
  };
}
