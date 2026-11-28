import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type RateLimitInfo,
} from './index.js';

export type LlmPriority = 'interactive' | 'background';

/** The provider's last reported budget, shared by every worker (absolute epoch ms). */
export interface RateLimitState {
  cooldownUntil?: number;
  limitTokens?: number;
  remainingTokens?: number;
  tokensResetAt?: number;
  limitRequests?: number;
  remainingRequests?: number;
  requestsResetAt?: number;
  /** Consecutive provider failures (circuit breaker). */
  failures?: number;
}

/** Where the state lives: Redis across workers (task-engine RedisRateStore), memory for one process and tests. */
export interface RateStateStore {
  read(): Promise<RateLimitState>;
  write(s: RateLimitState): Promise<void>;
  /** Atomically take an estimate off the remaining budget, so concurrent admissions do not all spend the same tokens. */
  spend(tokens: number): Promise<void>;
}

export class InMemoryRateStore implements RateStateStore {
  s: RateLimitState = {};
  async read() {
    return { ...this.s };
  }
  async write(s: RateLimitState) {
    this.s = { ...this.s, ...s };
  }
  async spend(tokens: number) {
    if (this.s.remainingTokens !== undefined) this.s.remainingTokens -= tokens;
    if (this.s.remainingRequests !== undefined) this.s.remainingRequests -= 1;
  }
}

export interface GateOptions {
  /** Share of the provider's budget background calls must leave for interactive ones (default 0.3). */
  reserve?: number;
  /** A background call waits at most this long in total, then goes anyway (default 10 min). */
  maxBackgroundWaitMs?: number;
  /** An interactive call waits out a shared cooldown at most this long (default 20 s). */
  maxInteractiveWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWait?: (i: { priority: LlmPriority; waitMs: number; reason: 'cooldown' | 'reserve' }) => void;
}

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

/** Rough input size of a request, for the shared budget estimate (corrected by the next response's headers). */
const estimate = (r: LlmRequest) =>
  Math.ceil(
    JSON.stringify(r.messages).length / 4 + (r.tools ? JSON.stringify(r.tools).length / 4 : 0),
  ) + r.maxOutputTokens;

/**
 * Coordinates calls to one rate-limited provider across workers. It never changes what is asked or answered, only
 * when a call starts. Interactive calls wait only for a cooldown the provider imposed (a 429 another worker hit).
 * Background calls also leave `reserve` of the provider's remaining budget untouched and wait for its reset instead,
 * so a burst of briefings or summaries cannot use up the minute the owner is waiting in.
 */
export class RateLimitGate {
  constructor(
    private readonly store: RateStateStore,
    private readonly o: GateOptions = {},
  ) {}

  async admit(priority: LlmPriority, req: LlmRequest, signal?: AbortSignal): Promise<number> {
    const now = this.o.now ?? Date.now;
    const sleep = this.o.sleep ?? sleepFor;
    const cap =
      priority === 'interactive'
        ? (this.o.maxInteractiveWaitMs ?? 20_000)
        : (this.o.maxBackgroundWaitMs ?? 600_000);
    const start = now();
    const need = estimate(req);
    for (;;) {
      const s = await this.store.read();
      const t = now();
      const { until, reason } = this.until(s, t, priority, need);
      if (until <= t || t - start >= cap) {
        await this.store.spend(need);
        return t - start;
      }
      const waitMs = Math.min(until - t + 250, 60_000, cap - (t - start));
      this.o.onWait?.({ priority, waitMs, reason });
      await sleep(waitMs, signal);
    }
  }

  /** Background calls also wait for the reset rather than dip into the reserved share of the budget. */
  private until(s: RateLimitState, t: number, priority: LlmPriority, need: number) {
    let until = s.cooldownUntil ?? 0;
    let reason: 'cooldown' | 'reserve' = 'cooldown';
    if (priority === 'background') {
      const reserve = this.o.reserve ?? 0.3;
      const low = (rem?: number, lim?: number, reset?: number, cost = 1) =>
        rem !== undefined &&
        lim !== undefined &&
        reset !== undefined &&
        reset > t &&
        rem - cost < lim * reserve;
      for (const [rem, lim, reset, cost] of [
        [s.remainingTokens, s.limitTokens, s.tokensResetAt, need],
        [s.remainingRequests, s.limitRequests, s.requestsResetAt, 1],
      ] as const)
        if (low(rem, lim, reset, cost) && reset! > until) {
          until = reset!;
          reason = 'reserve';
        }
    }
    return { until, reason };
  }

  /**
   * How long until the provider is expected to accept this call (0 = now): a cooldown, a reported budget too small
   * for the input, or for background calls the reserve. Only a router asks; `admit` decides what actually waits.
   */
  async delayMs(priority: LlmPriority, req: LlmRequest): Promise<number> {
    const s = await this.store.read();
    const t = (this.o.now ?? Date.now)();
    const input = estimate(req) - req.maxOutputTokens;
    let { until } = this.until(s, t, priority, estimate(req));
    if (s.remainingTokens !== undefined && s.remainingTokens < input)
      until = Math.max(until, s.tokensResetAt ?? 0);
    if (s.remainingRequests !== undefined && s.remainingRequests < 1)
      until = Math.max(until, s.requestsResetAt ?? 0);
    return Math.max(0, until - t);
  }

  /** The provider failed (not a rate limit): leave it alone for 15 s, doubling to at most 5 minutes. */
  async failed(): Promise<void> {
    const failures = ((await this.store.read()).failures ?? 0) + 1;
    await this.store.write({ failures });
    await this.cooldown(Math.min(15_000 * 2 ** (failures - 1), 300_000));
  }

  async succeeded(): Promise<void> {
    if ((await this.store.read()).failures) await this.store.write({ failures: 0 });
  }

  /** The provider's headers after a response: the real remaining budget. */
  async observe(r?: RateLimitInfo): Promise<void> {
    if (!r) return;
    const now = (this.o.now ?? Date.now)();
    await this.store.write({
      ...(r.limitTokens !== undefined ? { limitTokens: r.limitTokens } : {}),
      ...(r.remainingTokens !== undefined ? { remainingTokens: r.remainingTokens } : {}),
      ...(r.resetTokensMs !== undefined ? { tokensResetAt: now + r.resetTokensMs } : {}),
      ...(r.limitRequests !== undefined ? { limitRequests: r.limitRequests } : {}),
      ...(r.remainingRequests !== undefined ? { remainingRequests: r.remainingRequests } : {}),
      ...(r.resetRequestsMs !== undefined ? { requestsResetAt: now + r.resetRequestsMs } : {}),
    });
  }

  /**
   * A 429: every worker pauses until the provider's retry-after (a daily limit can mean an hour; waits stay capped by
   * maxInteractiveWaitMs / maxBackgroundWaitMs, and a FailoverProvider routes around it meanwhile).
   */
  async cooldown(retryAfterMs: number): Promise<void> {
    const until = (this.o.now ?? Date.now)() + Math.min(Math.max(retryAfterMs, 1000), 3_600_000);
    const s = await this.store.read();
    if ((s.cooldownUntil ?? 0) < until) await this.store.write({ cooldownUntil: until });
  }
}

/** Routes every call through the gate. Sits under RetryingProvider, so each retry is admitted (and recorded) too. */
export class GatedProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly inner: LlmProvider,
    private readonly gate: RateLimitGate,
  ) {
    this.name = inner.name;
  }
  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    // Fail open: if the shared state is unreachable (Redis down) the call goes ahead, like before the gate existed.
    const waited = await this.gate
      .admit(opts.priority ?? 'interactive', req, opts.signal)
      .catch((e: unknown) => {
        if (e instanceof LlmError && e.kind === 'cancelled') throw e;
        return 0;
      });
    try {
      const res = await this.inner.chat(req, opts);
      await this.gate.observe(res.rateLimit).catch(() => undefined);
      return waited ? { ...res, waitedMs: (res.waitedMs ?? 0) + waited } : res;
    } catch (e) {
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
