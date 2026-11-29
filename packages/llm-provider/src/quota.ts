import { requestBytes, type Estimate } from './gate.js';
import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmUsage,
} from './index.js';

/** Per-route (`provider:model`) daily counters shared by every worker: Redis in production, memory in tests. */
export interface UsageStore {
  /** Atomically add `units` to today's `neurons` unless that would pass `cap`. False = nothing was added. */
  reserve(route: string, day: string, units: number, cap: number, limit: number): Promise<boolean>;
  add(route: string, day: string, counts: Record<string, number>): Promise<void>;
  read(route: string, day: string): Promise<Record<string, number>>;
  /** Marks a request in flight; call the returned function when it ends. */
  begin(route: string): Promise<() => Promise<void>>;
}

export class InMemoryUsageStore implements UsageStore {
  readonly days = new Map<string, Record<string, number>>();
  readonly inFlight = new Map<string, number>();
  private row(route: string, day: string) {
    const k = `${day}:${route}`;
    let r = this.days.get(k);
    if (!r) this.days.set(k, (r = {}));
    return r;
  }
  async reserve(route: string, day: string, units: number, cap: number, limit: number) {
    const r = this.row(route, day);
    r.neuronLimit = limit;
    if ((r.neurons ?? 0) + units > cap) return false;
    r.neurons = (r.neurons ?? 0) + units;
    return true;
  }
  async add(route: string, day: string, counts: Record<string, number>) {
    const r = this.row(route, day);
    for (const [k, v] of Object.entries(counts)) r[k] = (r[k] ?? 0) + v;
  }
  async read(route: string, day: string) {
    return { ...this.row(route, day) };
  }
  async begin(route: string) {
    const bump = (n: number) => this.inFlight.set(route, (this.inFlight.get(route) ?? 0) + n);
    bump(1);
    return async () => void bump(-1);
  }
}

/** The allowance's day: Cloudflare resets at 00:00 UTC. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const msToUtcMidnight = (ms: number) => 86_400_000 - (ms % 86_400_000);

export interface NeuronBudgetOptions {
  /** The usage store's key for the allowance. Every model drawing on the same account uses the same one. */
  route: string;
  /** Neurons this process family may spend per UTC day. */
  limit: number;
  /** This model may only spend while the day's total is within this share of `limit` (default 1: all of it). */
  share?: number;
  /** Share of `limit` background calls must leave for the owner's requests. */
  reserve?: number;
  neuronsPerMInput: number;
  neuronsPerMOutput: number;
  now?: () => number;
}

/**
 * Never spend past the daily allowance. The worst case of a call is reserved before it is sent (atomically, so
 * concurrent workers cannot share the same room), then corrected to what the provider reports. Fails CLOSED: if the
 * counter cannot be read, the call is not made.
 */
export class NeuronBudgetProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly inner: LlmProvider,
    private readonly store: UsageStore,
    private readonly o: NeuronBudgetOptions,
  ) {
    this.name = inner.name;
  }

  /** What an estimated call would cost, for diagnostics. */
  expected(e: Estimate): number {
    return this.neurons(e.inputTokens, e.outputTokens);
  }

  private neurons(inputTokens: number, outputTokens: number): number {
    return Math.ceil(
      (inputTokens * this.o.neuronsPerMInput + outputTokens * this.o.neuronsPerMOutput) / 1e6,
    );
  }

  /** The most a call is expected to cost: input at a pessimistic 3 bytes a token, output at its limit. */
  worstCase(req: LlmRequest): number {
    return this.neurons(Math.ceil(requestBytes(req) / 3), req.maxOutputTokens);
  }

  private cap(priority: 'interactive' | 'background') {
    const mine = priority === 'background' ? 1 - (this.o.reserve ?? 0.3) : 1;
    return Math.floor(this.o.limit * Math.min(mine, this.o.share ?? 1));
  }

  async hasRoom(req: LlmRequest, priority: 'interactive' | 'background'): Promise<boolean> {
    const day = utcDay((this.o.now ?? Date.now)());
    const used = (await this.store.read(this.o.route, day)).neurons ?? 0;
    return used + this.worstCase(req) <= this.cap(priority);
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const now = (this.o.now ?? Date.now)();
    const day = utcDay(now);
    const held = this.worstCase(req);
    const ok = await this.store.reserve(
      this.o.route,
      day,
      held,
      this.cap(opts.priority ?? 'interactive'),
      this.o.limit,
    );
    if (!ok)
      throw new LlmError(`${this.name} daily allowance budget used up`, 'rate_limit', {
        code: 'quota',
        retryAfterMs: msToUtcMidnight(now),
      });
    const settle = (delta: number) =>
      this.store.add(this.o.route, day, { neurons: delta }).catch(() => undefined);
    try {
      const res = await this.inner.chat(req, opts);
      const used = this.spent(res.usage) ?? held;
      await settle(used - held);
      return { ...res, neurons: used };
    } catch (e) {
      if (e instanceof LlmError && e.opts.code === '3036') {
        // The provider says today is spent (something else uses the account too): stop until tomorrow.
        const used = (await this.store.read(this.o.route, day)).neurons ?? 0;
        await settle(Math.max(0, this.o.limit - used));
      } else if (e instanceof LlmError && ['rate_limit', 'auth', 'bad_request'].includes(e.kind))
        await settle(-held); // refused before any inference
      throw e; // timeout, cancel, broken connection: it may have run, so the reservation stays
    }
  }

  /** Undefined when the provider reported no usage. */
  private spent(u: LlmUsage): number | undefined {
    return u.inputTokens || u.outputTokens
      ? this.neurons(u.inputTokens, u.outputTokens)
      : undefined;
  }
}
