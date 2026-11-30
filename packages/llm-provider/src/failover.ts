import type { Estimate, RateLimitGate } from './gate.js';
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
  type Routing,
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
  /** What an estimated call would cost against that allowance. */
  neurons?(e: Estimate): number;
}

export interface FailoverOptions {
  /** Extra delay worth accepting to stay with an earlier provider instead of switching (default 2 s). */
  preferMs?: number;
  /** The longest an interactive call waits for capacity (default 20 s). */
  maxWaitMs?: number;
  /** The same once the run has used tools: giving up then throws that work away (default 40 s). */
  midTaskWaitMs?: number;
  /** The longest a background call waits for an earlier provider's capacity (default 1 min; it holds a worker slot). */
  maxBackgroundWaitMs?: number;
  stats?: UsageStore;
  now?: () => number;
  onSwitch?: (s: ProviderSwitch & { profile: ModelProfile }) => void;
  onRouted?: (r: LlmResponse) => void;
}

/** Failures that say the provider itself is unwell: it is left alone for a growing while. */
const BREAKS = new Set(['server', 'connection', 'timeout', 'auth', 'invalid_response']);

/** A reply that is unusable as it stands. Says nothing about the provider's health: no breaker. */
const BAD_REPLY = new Set(['empty_reply', 'malformed_reply']);

function jsonObject(text: string): boolean {
  if (!text.trim()) return true; // a call without arguments
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** Neither text nor a tool call, or a call that cannot be read. Whether a tool exists is the agent loop's business. */
function defect(res: LlmResponse): 'empty_reply' | 'malformed_reply' | undefined {
  if (!res.content?.trim() && !res.toolCalls.length) return 'empty_reply';
  if (res.toolCalls.some((c) => !c.name || !jsonObject(c.arguments))) return 'malformed_reply';
  return undefined;
}

type View = Awaited<ReturnType<RateLimitGate['peek']>> & { route: Route; room: boolean };

/**
 * Routes each model call, not each run, by capacity. Providers are preferred in their configured order. A later one is
 * used when the earlier one's wait would make it slower than switching (by more than `preferMs`), when the request does
 * not fit it, or when it failed. Background calls wait for the earlier provider instead, which keeps the others free
 * for the owner. It is arithmetic only: no model is consulted and the request is never changed. The conversation (with
 * its tool calls and results) travels with every request, and only the inference call is ever repeated, never a tool.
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
    // earlier turns reach the model as plain text, so a tool result in the request is this run's own work
    const first = this.o.maxWaitMs ?? 20_000;
    const cap =
      priority !== 'interactive'
        ? (this.o.maxBackgroundWaitMs ?? 60_000)
        : req.messages.some((m) => m.role === 'tool')
          ? Math.max(first, this.o.midTaskWaitMs ?? 40_000)
          : first;
    const switches: ProviderSwitch[] = [];
    const errors: LlmError[] = [];
    let streamed = false;
    const callOpts = opts.onTextDelta
      ? {
          ...opts,
          onTextDelta: (d: string) => ((streamed = true), opts.onTextDelta!(d)),
        }
      : opts;

    // two routes can be one model for this profile (the fast profile may already use the second one): ask it once
    const ids = this.routes.map((r) => this.id(r, req));
    const routes = this.routes.filter((_, i) => ids.indexOf(ids[i]!) === i);
    const views = await Promise.all(routes.map((r) => this.view(r, req, priority)));
    const considered: Routing['considered'] = views.map((v) => ({
      route: this.id(v.route, req),
      ...(Number.isFinite(v.waitMs) ? { waitMs: v.waitMs } : {}),
      expectedLatencyMs: v.latencyMs,
    }));
    const usable = (v: View) => v.room && v.waitMs <= cap;
    /** Waiting this long here still beats (or nearly beats) the best later route. */
    const allowance = (i: number) => {
      const later = views.slice(i + 1).filter(usable);
      if (priority === 'background' || !later.length) return cap;
      const best = Math.min(...later.map((v) => v.waitMs + v.latencyMs));
      return Math.min(cap, Math.max(0, best + (this.o.preferMs ?? 2000) - views[i]!.latencyMs));
    };
    const routed = (res: LlmResponse, i: number, from: ProviderSwitch[]): LlmResponse => {
      const v = views[i]!;
      delete considered[i]!.skipped;
      const first = considered[0]!.skipped;
      const out: LlmResponse = {
        ...res,
        ...(from.length ? { switches: from } : {}),
        routing: {
          why: i === 0 ? (res.waitedMs ? 'waited' : 'preferred') : `switched:${first}`,
          priority,
          estimatedInputTokens: v.estimate.inputTokens,
          estimatedOutputTokens: v.estimate.outputTokens,
          ...(v.route.neurons ? { estimatedNeurons: v.route.neurons(v.estimate) } : {}),
          considered,
        },
      };
      this.o.onRouted?.(out);
      return out;
    };
    const skip = async (i: number, reason: ProviderSwitch['reason'], detail?: string) => {
      const s = { from: this.id(views[i]!.route, req), reason };
      switches.push(s);
      considered[i]!.skipped = detail ?? reason;
      this.o.onSwitch?.({ ...s, profile: req.profile });
      await this.count(s.from, { [`switchedFrom:${reason}`]: 1 });
    };

    const waiting: Array<{ i: number; delay: number }> = [];
    for (const [i, v] of views.entries()) {
      if (opts.signal?.aborted) throw new LlmError('cancelled', 'cancelled');
      const allowed = allowance(i);
      considered[i]!.allowedWaitMs = allowed;
      if (!v.room) {
        await skip(i, 'quota');
        continue;
      }
      if (v.waitMs > allowed) {
        waiting.push({ i, delay: v.waitMs });
        const reason =
          v.limit === 'cooldown' || v.limit === 'too_large' ? v.limit : ('capacity' as const);
        if (views.length > 1) await skip(i, reason, v.limit);
        continue;
      }
      try {
        return routed(await this.attempt(v, req, { ...callOpts, maxWaitMs: allowed }), i, switches);
      } catch (e) {
        if (!(e instanceof LlmError) || e.kind === 'cancelled' || streamed || opts.signal?.aborted)
          throw e;
        if (e.opts.code === 'capacity') {
          // another call booked it first
          waiting.push({ i, delay: e.retryAfterMs ?? Infinity });
          await skip(i, 'capacity');
          continue;
        }
        // The first provider (any of its models) rejecting a request is usually the model's own malformed tool call:
        // the agent loop recovers from that. "Too large" (413), or another provider rejecting it, moves on.
        const primary = v.route.provider === this.name;
        if (e.kind === 'bad_request' && e.opts.status !== 413 && primary) throw e;
        errors.push(e);
        if (i < views.length - 1) await skip(i, e.kind);
        else considered[i]!.skipped = e.kind;
      }
    }

    // Nobody is worth it by comparison, or the ones that were have just failed, but somebody can still take it within
    // the cap: the quickest of those.
    const best = waiting
      .filter((w) => w.delay <= cap)
      .sort((a, b) => a.delay + views[a.i]!.latencyMs - (b.delay + views[b.i]!.latencyMs))[0];
    if (best) {
      // it was passed over only for now: it is not a switch if it is the one that answers
      const own = this.id(views[best.i]!.route, req);
      const res = await this.attempt(views[best.i]!, req, { ...callOpts, maxWaitMs: cap });
      return routed(
        res,
        best.i,
        switches.filter((s) => s.from !== own),
      );
    }
    if (!errors.length) {
      if (views.every((v) => v.limit === 'too_large'))
        throw new LlmError('request is larger than any provider allows', 'bad_request', {
          status: 413,
          retryable: false,
        });
      const soonest = Math.min(...waiting.map((w) => w.delay));
      throw new LlmError('no provider has capacity left', 'rate_limit', {
        ...(Number.isFinite(soonest) ? { retryAfterMs: soonest } : {}),
      });
    }
    // Report the shortest wait there is, so the retry layer does not give up while someone frees up soon.
    const retryable = errors
      .filter((e) => e.retryable)
      .sort((a, b) => (a.retryAfterMs ?? 0) - (b.retryAfterMs ?? 0))[0];
    const cooling = Math.min(...waiting.map((w) => w.delay));
    if (retryable && (retryable.retryAfterMs ?? 0) <= cooling) throw retryable;
    // Someone is only cooling down: report that, so the bounded retry and recovery path gets its chance.
    if (Number.isFinite(cooling))
      throw new LlmError('no provider can take the call now', 'rate_limit', {
        retryAfterMs: cooling,
        cause: errors.at(-1),
      });
    throw errors.at(-1)!;
  }

  /** If the shared state cannot be read, the route is assumed free: admission and the provider still enforce. */
  private async view(
    route: Route,
    req: LlmRequest,
    priority: 'interactive' | 'background',
  ): Promise<View> {
    const room = route.hasRoom ? await route.hasRoom(req, priority).catch(() => false) : true;
    const peek = await route
      .gate(req.profile)
      .peek(priority, req)
      .catch(() => ({
        waitMs: 0,
        latencyMs: 0,
        estimate: { inputTokens: 0, outputTokens: 0 },
      }));
    return { route, room, ...peek };
  }

  private id(route: Route, req: LlmRequest) {
    return `${route.provider}:${route.model(req.profile)}`;
  }

  private async count(id: string, counts: Record<string, number>) {
    await this.o.stats?.add(id, utcDay((this.o.now ?? Date.now)()), counts).catch(() => undefined);
  }

  private async attempt(v: View, req: LlmRequest, opts: LlmCallOptions): Promise<LlmResponse> {
    const { route } = v;
    const id = this.id(route, req);
    const gate = route.gate(req.profile);
    const done = await this.o.stats?.begin(id).catch(() => undefined);
    const who = opts.priority ?? 'interactive';
    const used = (res: LlmResponse) => ({
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      reasoningTokens: res.usage.reasoningTokens ?? 0,
      cachedInputTokens: res.usage.cachedInputTokens ?? 0,
      estimatedInputTokens: v.estimate.inputTokens,
      estimatedOutputTokens: v.estimate.outputTokens,
      latencyMs: res.latencyMs,
      waitedMs: res.waitedMs ?? 0,
    });
    try {
      const res = await route.llm.chat(req, opts);
      const bad = defect(res);
      if (bad) {
        await this.count(id, used(res)); // the tokens were spent all the same
        throw new LlmError(
          `${route.provider} returned an ${bad === 'empty_reply' ? 'empty' : 'unreadable'} reply (${res.finishReason}, ${res.usage.outputTokens} output tokens)`,
          'invalid_response',
          { retryable: true, code: bad },
        );
      }
      if (this.routes.length > 1) await gate.succeeded().catch(() => undefined);
      await this.count(id, { ok: 1, [who]: 1, ...used(res) });
      return {
        ...res,
        provider: route.provider,
        toolCalls: uniqueIds(res.toolCalls, req.messages),
      };
    } catch (e) {
      if (e instanceof LlmError && e.kind !== 'cancelled' && e.opts.code !== 'capacity') {
        await this.count(id, { [`failed:${e.kind}`]: 1, [who]: 1 });
        // With nowhere else to go, the breaker would only add waiting.
        if (this.routes.length > 1 && BREAKS.has(e.kind) && !BAD_REPLY.has(e.opts.code ?? ''))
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
