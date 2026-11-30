import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmUsage,
  type RateLimitInfo,
} from './index.js';
import { toOpenAiMessages } from './openai.js';

export type LlmPriority = 'interactive' | 'background';

/** Requests and tokens, per minute and per day. */
export type Resource = 'rpm' | 'tpm' | 'rpd' | 'tpd';
export type Limits = Partial<Record<Resource, number>>;
const WINDOW_MS: Record<Resource, number> = {
  rpm: 60_000,
  tpm: 60_000,
  rpd: 86_400_000,
  tpd: 86_400_000,
};

/** A budget that refills continuously, from empty to `limit` in one window. Below 0 = booked ahead. */
export interface Bucket {
  limit: number;
  level: number;
  at: number;
  /** The limit came from the provider's headers, which outrank the configured one. */
  reported?: boolean;
}

/** One admitted call that has not reported back. */
export interface Booking {
  seq: number;
  tokens: number;
  until: number;
}

/** Set by an allowance refusal, cleared by the first request that succeeds afterwards. */
export interface AllocationBlock {
  since: number;
  refusals: number;
  /** The earliest a request may be sent to find out whether the allowance is back. */
  probeAt: number;
}

/** Everything known about one `provider:model`, shared by every worker. */
export interface RateState {
  cooldownUntil?: number;
  /** Consecutive provider failures (circuit breaker). */
  failures?: number;
  buckets?: Partial<Record<Resource, Bucket>>;
  open?: Record<string, Booking>;
  seq?: number;
  /** The newest booking whose response headers were applied: an older answer arriving late is ignored. */
  headerSeq?: number;
  /** The account-wide record that the provider says its allowance is used up (quota.ts). */
  allocation?: AllocationBlock;
  /** Moving averages of what this route actually did. */
  latencyMs?: number;
  outputTokens?: number;
  bytesPerToken?: number;
}

/** Where the state lives: Redis across workers (task-engine RedisRateStore), memory for one process and tests. */
export interface RateStateStore {
  read(): Promise<RateState>;
  /** Atomic read-modify-write. `change` mutates the state it is given and may run more than once. */
  update<T>(change: (s: RateState) => T): Promise<T>;
}

export class InMemoryRateStore implements RateStateStore {
  s: RateState = {};
  async read() {
    return structuredClone(this.s);
  }
  async update<T>(change: (s: RateState) => T) {
    return change(this.s);
  }
}

export interface Estimate {
  inputTokens: number;
  outputTokens: number;
}

/** What stands in the way. `too_large` can never be sent: its wait is infinite. */
export type Shortage = Resource | 'cooldown' | 'too_large';
export interface Plan {
  waitMs: number;
  limit?: Shortage;
}

export interface Admission {
  ticket: string;
  waitedMs: number;
}

export interface GateOptions {
  /** The provider's published limits. Unset resources are not tracked. */
  limits?: Limits;
  /** A request estimated above this is not sent here (when something else can take it). */
  maxRequestTokens?: number;
  /** Share of every budget background calls must leave for interactive ones (default 0.3). */
  reserve?: number;
  /** The longest a call waits for capacity when the caller does not say (defaults 20 s and 1 min). */
  maxInteractiveWaitMs?: number;
  maxBackgroundWaitMs?: number;
  /** Starting guesses, replaced by measurements as calls complete. */
  expectedOutputTokens?: number;
  expectedLatencyMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWait?: (i: { priority: LlmPriority; waitMs: number; limit?: Shortage }) => void;
}

/** Starts pessimistic (more tokens than likely); corrected from the provider's reported usage. */
const BYTES_PER_TOKEN = 3.5;
/** How far past a per-minute limit the input estimate must be before a request is not even tried. */
const SIZE_SLACK = 1.15;
/** A booking that never reported back (crashed worker) stops counting as in flight after this. */
const BOOKING_TTL_MS = 5 * 60_000;

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new LlmError('cancelled', 'cancelled'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => (clearTimeout(t), reject(new LlmError('cancelled', 'cancelled'))),
      {
        once: true,
      },
    );
  });

/** The request as it goes over the wire, in UTF-8 bytes: every message, tool schema and response schema. */
export function requestBytes(r: LlmRequest): number {
  return new TextEncoder().encode(
    JSON.stringify({
      messages: toOpenAiMessages(r.messages),
      tools: r.tools?.map((t) => ({ type: 'function', function: t })),
      response_format: r.jsonSchema,
    }),
  ).length;
}

const average = (old: number | undefined, x: number) =>
  old === undefined ? x : old + 0.2 * (x - old);

/**
 * The capacity of one rate-limited route, shared across workers. It never changes what is asked or answered, only
 * whether and when a call starts. A call books its estimated cost atomically before it is sent, so concurrent calls
 * cannot spend the same budget; the booking is corrected from the response. An interactive call may book ahead (the
 * level goes negative and later calls queue behind it). A background call never books ahead and leaves `reserve` of
 * every budget untouched.
 */
export class RateLimitGate {
  constructor(
    private readonly store: RateStateStore,
    private readonly o: GateOptions = {},
  ) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  estimate(s: RateState, req: LlmRequest): Estimate {
    return {
      inputTokens: Math.ceil(requestBytes(req) / (s.bytesPerToken ?? BYTES_PER_TOKEN)),
      outputTokens: Math.min(
        req.maxOutputTokens,
        Math.ceil(s.outputTokens ?? this.o.expectedOutputTokens ?? 400),
      ),
    };
  }

  /** The buckets as of now, created full from the configured limits. */
  private buckets(s: RateState, t: number): Array<[Resource, Bucket]> {
    const all = (s.buckets ??= {});
    for (const [r, limit] of Object.entries(this.o.limits ?? {}) as Array<[Resource, number]>) {
      const b = (all[r] ??= { limit, level: limit, at: t });
      if (!b.reported) b.limit = limit;
    }
    const list = Object.entries(all) as Array<[Resource, Bucket]>;
    for (const [r, b] of list) {
      b.level = Math.min(b.limit, b.level + (Math.max(0, t - b.at) * b.limit) / WINDOW_MS[r]);
      b.at = Math.max(b.at, t);
    }
    return list;
  }

  private plan(s: RateState, t: number, priority: LlmPriority, e: Estimate): Plan {
    const tokens = e.inputTokens + e.outputTokens;
    const never: Plan = { waitMs: Infinity, limit: 'too_large' };
    if (tokens > (this.o.maxRequestTokens ?? Infinity)) return never;
    let waitMs = Math.max(0, (s.cooldownUntil ?? 0) - t);
    let limit: Shortage | undefined = waitMs ? 'cooldown' : undefined;
    for (const [r, b] of this.buckets(s, t)) {
      const counted = r === 'tpm' || r === 'tpd';
      // Estimates are rough, and a route that is never tried never measures better ones. Only an input clearly too
      // big rules it out; otherwise the call needs at most a full budget, and the provider's own 413 is the authority.
      if (counted && e.inputTokens > b.limit * SIZE_SLACK) return never;
      const need = counted ? Math.min(tokens, b.limit) : 1;
      const floor =
        priority === 'background' ? Math.min((this.o.reserve ?? 0.3) * b.limit, b.limit - need) : 0;
      const short = floor + need - b.level;
      const wait = short > 0 ? Math.ceil((short * WINDOW_MS[r]) / b.limit) : 0;
      if (wait > waitMs) [waitMs, limit] = [wait, r];
    }
    return { waitMs, ...(limit ? { limit } : {}) };
  }

  /** What sending this now would take. Books nothing. */
  async peek(priority: LlmPriority, req: LlmRequest) {
    const s = await this.store.read();
    const estimate = this.estimate(s, req);
    return {
      ...this.plan(s, this.now(), priority, estimate),
      estimate,
      latencyMs: Math.round(s.latencyMs ?? this.o.expectedLatencyMs ?? 2000),
    };
  }

  /** Books the capacity if it is free within `maxWaitMs` (background: only if it is free now). */
  private book(priority: LlmPriority, req: LlmRequest, maxWaitMs: number) {
    const ticket = crypto.randomUUID();
    return this.store.update((s) => {
      const t = this.now();
      const estimate = this.estimate(s, req);
      const plan = this.plan(s, t, priority, estimate);
      if (plan.waitMs > maxWaitMs || (priority === 'background' && plan.waitMs > 0))
        return { ...plan, ticket: undefined };
      const tokens = estimate.inputTokens + estimate.outputTokens;
      for (const [r, b] of this.buckets(s, t)) b.level -= r === 'tpm' || r === 'tpd' ? tokens : 1;
      const open = (s.open ??= {});
      for (const [id, b] of Object.entries(open)) if (b.until <= t) delete open[id];
      s.seq = (s.seq ?? 0) + 1;
      open[ticket] = { seq: s.seq, tokens, until: t + plan.waitMs + BOOKING_TTL_MS };
      return { ...plan, ticket };
    });
  }

  /** Waits for capacity and books it, or refuses if that would take longer than `maxWaitMs`. */
  async admit(
    priority: LlmPriority,
    req: LlmRequest,
    signal?: AbortSignal,
    maxWaitMs?: number,
  ): Promise<Admission> {
    const sleep = this.o.sleep ?? sleepFor;
    const cap =
      maxWaitMs ??
      (priority === 'interactive'
        ? (this.o.maxInteractiveWaitMs ?? 20_000)
        : (this.o.maxBackgroundWaitMs ?? 60_000));
    const start = this.now();
    for (;;) {
      const left = Math.max(0, cap - (this.now() - start));
      const b = await this.book(priority, req, left);
      if (b.ticket) {
        if (b.waitMs > 0) {
          this.o.onWait?.({ priority, waitMs: b.waitMs, limit: b.limit });
          await sleep(b.waitMs, signal).catch(async (e: unknown) => {
            await this.settle(b.ticket, { refused: true });
            throw e;
          });
        }
        return { ticket: b.ticket, waitedMs: this.now() - start };
      }
      // a background call books nothing ahead: it sleeps and asks again
      if (priority === 'background' && b.waitMs <= left && b.waitMs > 0) {
        const waitMs = Math.min(b.waitMs + 50, 60_000);
        this.o.onWait?.({ priority, waitMs, limit: b.limit });
        await sleep(waitMs, signal);
        continue;
      }
      if (b.limit === 'too_large')
        throw new LlmError('request is larger than this provider allows', 'bad_request', {
          status: 413,
          code: 'capacity',
          retryable: false,
        });
      throw new LlmError(`no capacity within ${cap} ms (${b.limit})`, 'rate_limit', {
        code: 'capacity',
        retryAfterMs: b.waitMs,
      });
    }
  }

  /**
   * Corrects a booking from what happened. `refused`: the provider did no work, so it is given back. Otherwise the
   * reported usage replaces the estimate (cached input is not counted by Groq, and only reported hits are credited);
   * without usage the booking stands. The provider's own headers outrank this arithmetic.
   */
  async settle(
    ticket: string | undefined,
    o: {
      refused?: boolean;
      usage?: LlmUsage;
      rateLimit?: RateLimitInfo;
      latencyMs?: number;
      bytes?: number;
    },
  ): Promise<void> {
    await this.store.update((s) => {
      const t = this.now();
      const mine = ticket ? s.open?.[ticket] : undefined;
      if (ticket) delete s.open?.[ticket];
      const u = o.usage;
      const reported = Boolean(u && (u.inputTokens || u.outputTokens));
      for (const [r, b] of this.buckets(s, t)) {
        if (!mine) break;
        const tokens = r === 'tpm' || r === 'tpd';
        if (o.refused) b.level += tokens ? mine.tokens : 1;
        else if (reported && tokens)
          b.level += mine.tokens - (u!.inputTokens - (u!.cachedInputTokens ?? 0) + u!.outputTokens);
        b.level = Math.min(b.level, b.limit);
      }
      const h = o.rateLimit;
      if (h && (!mine || mine.seq >= (s.headerSeq ?? 0))) {
        if (mine) s.headerSeq = mine.seq;
        const open = Object.values(s.open ?? {});
        const apply = (r: Resource, limit?: number, remaining?: number, pending = 0) => {
          const all = (s.buckets ??= {});
          const max = limit ?? all[r]?.limit;
          // calls still in flight may not be in the provider's figure yet: subtracting them can only be cautious
          if (max !== undefined && remaining !== undefined)
            all[r] = { limit: max, level: remaining - pending, at: t, reported: true };
        };
        apply(
          'tpm',
          h.limitTokens,
          h.remainingTokens,
          open.reduce((n, b) => n + b.tokens, 0),
        );
        apply('rpd', h.limitRequests, h.remainingRequests, open.length);
      }
      if (!o.refused && reported) {
        if (o.latencyMs !== undefined) s.latencyMs = average(s.latencyMs, o.latencyMs);
        s.outputTokens = average(s.outputTokens, u!.outputTokens);
        if (o.bytes && u!.inputTokens)
          s.bytesPerToken = average(
            s.bytesPerToken,
            Math.min(6, Math.max(2, o.bytes / u!.inputTokens)),
          );
      }
    });
  }

  /** The provider failed (not a rate limit): leave it alone for 15 s, doubling to at most 5 minutes. */
  async failed(): Promise<void> {
    const failures = await this.store.update((s) => (s.failures = (s.failures ?? 0) + 1));
    await this.cooldown(Math.min(15_000 * 2 ** (failures - 1), 300_000));
  }

  async succeeded(): Promise<void> {
    await this.store.update((s) => void delete s.failures);
  }

  /** A 429: every worker pauses until the provider's retry-after (a daily limit can mean an hour). */
  async cooldown(retryAfterMs: number): Promise<void> {
    const until = this.now() + Math.min(Math.max(retryAfterMs, 1000), 3_600_000);
    await this.store.update((s) => void (s.cooldownUntil = Math.max(s.cooldownUntil ?? 0, until)));
  }
}

/** Books capacity for every call of a route. Sits under the router and the retry layer, so each attempt is counted. */
export class GatedProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly inner: LlmProvider,
    private readonly gate: RateLimitGate,
  ) {
    this.name = inner.name;
  }
  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    // Fail open: if the shared state is unreachable (Redis down) the call goes ahead; the provider still enforces.
    const admitted = await this.gate
      .admit(opts.priority ?? 'interactive', req, opts.signal, opts.maxWaitMs)
      .catch((e: unknown) => {
        if (e instanceof LlmError) throw e;
        return undefined;
      });
    const settle = (o: Parameters<RateLimitGate['settle']>[1]) =>
      this.gate.settle(admitted?.ticket, o).catch(() => undefined);
    try {
      const res = await this.inner.chat(req, opts);
      await settle({
        usage: res.usage,
        rateLimit: res.rateLimit,
        latencyMs: res.latencyMs,
        bytes: requestBytes(req),
      });
      const waited = admitted?.waitedMs;
      return waited ? { ...res, waitedMs: (res.waitedMs ?? 0) + waited } : res;
    } catch (e) {
      // anything else (timeout, broken connection, server error) may have run: the booking stands
      await settle({
        refused: e instanceof LlmError && ['rate_limit', 'auth', 'bad_request'].includes(e.kind),
      });
      if (e instanceof LlmError && e.kind === 'rate_limit')
        await this.gate.cooldown(e.retryAfterMs ?? 5000).catch(() => undefined);
      throw e;
    }
  }
}

/** Marks every call of a provider with a priority (the run's origin decides it; nothing about the content does). */
export function withPriority(inner: LlmProvider, priority: LlmPriority): LlmProvider {
  return { name: inner.name, chat: (req, opts = {}) => inner.chat(req, { ...opts, priority }) };
}
