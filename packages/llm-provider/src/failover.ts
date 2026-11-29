import type { RateLimitGate } from './gate.js';
import {
  LlmError,
  type LlmCallOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type ModelProfile,
  type ProviderSwitch,
} from './index.js';
import { utcDay, type UsageStore } from './quota.js';

/** One provider (and its model per profile) the router may send a call to. */
export interface Route {
  provider: string;
  model(profile: ModelProfile): string;
  /** Already gated (and budgeted, where there is an allowance). */
  llm: LlmProvider;
  /** The shared rate state for the model that serves this profile. */
  gate(profile: ModelProfile): RateLimitGate;
  /** False = today's allowance cannot cover this call. */
  hasRoom?(req: LlmRequest, priority: 'interactive' | 'background'): Promise<boolean>;
}

export interface FailoverOptions {
  /** Tried first for calls that offer tools (the agent's own steps); other calls keep the configured order. */
  toolsFirst?: string;
  /** A provider that would make the call wait longer than this is skipped while another can take it (default 2 s). */
  maxWaitMs?: number;
  stats?: UsageStore;
  now?: () => number;
  onSwitch?: (s: ProviderSwitch & { profile: ModelProfile }) => void;
}

/** Failures that say the provider itself is unwell: it is left alone for a growing while. */
const BREAKS = new Set(['server', 'connection', 'timeout', 'auth', 'invalid_response']);

const EMPTY_REPLY = 'empty_reply';

/**
 * Sends each model call to the first provider, in preference order for that kind of call, that can take it now. It is infrastructure only:
 * the request is never changed, the conversation (with its tool calls and results) travels with every request, and
 * only the inference call is ever repeated, never a tool. When none can take it now, it waits (bounded, by the gate)
 * for the one that frees up first, and the retry layer above does the rest.
 */
export class FailoverProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly routes: Route[],
    private readonly o: FailoverOptions = {},
  ) {
    if (!routes.length) throw new Error('no inference provider configured');
    this.name = routes[0]!.provider;
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const priority = opts.priority ?? 'interactive';
    const switches: ProviderSwitch[] = [];
    const waiting: Array<{ route: Route; delay: number }> = [];
    const errors: LlmError[] = [];
    let streamed = false;
    const callOpts = opts.onTextDelta
      ? {
          ...opts,
          onTextDelta: (d: string) => ((streamed = true), opts.onTextDelta!(d)),
        }
      : opts;

    const skip = async (route: Route, reason: ProviderSwitch['reason']) => {
      const s = { from: this.id(route, req), reason };
      switches.push(s);
      this.o.onSwitch?.({ ...s, profile: req.profile });
      await this.count(s.from, { [`switchedFrom:${reason}`]: 1 });
    };

    const first = req.tools?.length ? this.o.toolsFirst : undefined;
    const order = first
      ? [...this.routes].sort((a, b) => Number(b.provider === first) - Number(a.provider === first))
      : this.routes;

    for (const route of order) {
      if (opts.signal?.aborted) throw new LlmError('cancelled', 'cancelled');
      if (route.hasRoom && !(await route.hasRoom(req, priority).catch(() => false))) {
        await skip(route, 'quota');
        continue;
      }
      const delay = await route
        .gate(req.profile)
        .delayMs(priority, req)
        .catch(() => 0);
      if (delay > (this.o.maxWaitMs ?? 2000)) {
        waiting.push({ route, delay });
        if (this.routes.length > 1) await skip(route, 'cooldown');
        continue;
      }
      try {
        return await this.attempt(route, req, callOpts, switches);
      } catch (e) {
        if (!(e instanceof LlmError) || e.kind === 'cancelled' || streamed || opts.signal?.aborted)
          throw e;
        // The primary provider rejecting a request is usually the model's own malformed tool call: the agent loop
        // recovers from that. "Too large" (413), or any other provider rejecting it, is worth another provider.
        if (e.kind === 'bad_request' && e.opts.status !== 413 && route === this.routes[0]) throw e;
        errors.push(e);
        if (route !== order.at(-1)) await skip(route, e.kind);
      }
    }

    if (!errors.length) {
      const soonest = waiting.sort((a, b) => a.delay - b.delay)[0];
      if (soonest) {
        // it was passed over only for now: it is not a switch if it is the one that answers
        const own = this.id(soonest.route, req);
        const others = switches.filter((s) => s.from !== own);
        return this.attempt(soonest.route, req, callOpts, others);
      }
      throw new LlmError('no provider has allowance left', 'rate_limit');
    }
    // Report the shortest wait there is, so the retry layer does not give up while someone frees up soon.
    const retryable = errors
      .filter((e) => e.retryable)
      .sort((a, b) => (a.retryAfterMs ?? 0) - (b.retryAfterMs ?? 0))[0];
    const cooling = Math.min(...waiting.map((w) => w.delay));
    if (retryable && (retryable.retryAfterMs ?? 0) <= cooling) throw retryable;
    // Someone is only cooling down: report that, so the bounded retry and recovery path gets its chance.
    if (waiting.length)
      throw new LlmError('no provider can take the call now', 'rate_limit', {
        retryAfterMs: cooling,
        cause: errors.at(-1),
      });
    throw errors.at(-1)!;
  }

  private id(route: Route, req: LlmRequest) {
    return `${route.provider}:${route.model(req.profile)}`;
  }

  private async count(id: string, counts: Record<string, number>) {
    await this.o.stats?.add(id, utcDay((this.o.now ?? Date.now)()), counts).catch(() => undefined);
  }

  private async attempt(
    route: Route,
    req: LlmRequest,
    opts: LlmCallOptions,
    switches: ProviderSwitch[],
  ): Promise<LlmResponse> {
    const id = this.id(route, req);
    const gate = route.gate(req.profile);
    const done = await this.o.stats?.begin(id).catch(() => undefined);
    const who = opts.priority ?? 'interactive';
    try {
      const res = await route.llm.chat(req, opts);
      // Neither text nor a tool call answers nothing (e.g. a reasoning model that only thought).
      if (!res.content?.trim() && !res.toolCalls.length)
        throw new LlmError(
          `${route.provider} returned an empty reply (${res.finishReason}, ${res.usage.outputTokens} output tokens)`,
          'invalid_response',
          { retryable: true, code: EMPTY_REPLY },
        );
      if (this.routes.length > 1) await gate.succeeded().catch(() => undefined);
      await this.count(id, {
        ok: 1,
        [who]: 1,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        reasoningTokens: res.usage.reasoningTokens ?? 0,
        cachedInputTokens: res.usage.cachedInputTokens ?? 0,
        latencyMs: res.latencyMs,
        waitedMs: res.waitedMs ?? 0,
      });
      return {
        ...res,
        provider: route.provider,
        toolCalls: uniqueIds(res.toolCalls, req.messages),
        ...(switches.length ? { switches } : {}),
      };
    } catch (e) {
      if (e instanceof LlmError && e.kind !== 'cancelled') {
        await this.count(id, { [`failed:${e.kind}`]: 1, [who]: 1 });
        // With nowhere else to go, the breaker would only add waiting.
        // One empty reply says nothing about the provider's health: no breaker for it.
        if (this.routes.length > 1 && BREAKS.has(e.kind) && e.opts.code !== EMPTY_REPLY)
          await gate.failed().catch(() => undefined);
      }
      throw e;
    } finally {
      await done?.().catch(() => undefined);
    }
  }
}

/**
 * Tool-call ids key the execution journal, so they must be unique within a run. A provider that numbers calls
 * afresh each turn (or sends none) would make a new call look like one already executed.
 */
export function uniqueIds(calls: LlmToolCall[], history: LlmMessage[]): LlmToolCall[] {
  const used = new Set(
    history.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []).map((c) => c.id) : [])),
  );
  return calls.map((c) => {
    const id = c.id && !used.has(c.id) ? c.id : `call_${crypto.randomUUID().replaceAll('-', '')}`;
    used.add(id);
    return id === c.id ? c : { ...c, id };
  });
}
