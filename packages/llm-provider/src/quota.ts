import { InMemoryRateStore, requestBytes, type Estimate, type RateStateStore } from './gate.js';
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

/**
 * The day of Alfred's own budget. Cloudflare documents the same 00:00 UTC reset but has refused requests long after
 * it (docs/PROVIDERS.md), so nothing here assumes its allowance is back at midnight.
 */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const msToUtcMidnight = (ms: number) => 86_400_000 - (ms % 86_400_000);
const utcHour = (ms: number) => new Date(ms).toISOString().slice(0, 13);

/** Neurons spent in the last 24 hours, for diagnostics: whole hours, so it can take in up to one hour more. */
export async function neuronsLast24h(store: UsageStore, route: string, now: number) {
  const hours = await Promise.all(
    Array.from({ length: 25 }, (_, i) => store.read(route, utcHour(now - i * 3_600_000))),
  );
  return hours.reduce((n, h) => n + (h.neurons ?? 0), 0);
}

/** After a refusal one real request tries again: after 15 minutes, then 30, then hourly. A refused one costs nothing. */
const PROBE_FIRST_MS = 15 * 60_000;
const PROBE_MAX_MS = 60 * 60_000;
const probeInterval = (refusals: number) =>
  Math.min(PROBE_FIRST_MS * 2 ** (refusals - 1), PROBE_MAX_MS);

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
  /** Where a refusal is remembered. Every model of the account shares one (default: this instance only). */
  allocation?: RateStateStore;
  now?: () => number;
}

/**
 * Never spend past the daily allowance. The worst case of a call is reserved before it is sent (atomically, so
 * concurrent workers cannot share the same room), then corrected to what the provider reports. Fails CLOSED: if the
 * counter cannot be read, the call is not made. When the provider itself says the allowance is used up, only an
 * occasional request goes out until one succeeds; its refusal never changes what was counted as spent.
 */
export class NeuronBudgetProvider implements LlmProvider {
  readonly name: string;
  private readonly allocation: RateStateStore;
  constructor(
    private readonly inner: LlmProvider,
    private readonly store: UsageStore,
    private readonly o: NeuronBudgetOptions,
  ) {
    this.name = inner.name;
    this.allocation = o.allocation ?? new InMemoryRateStore();
  }

  private now() {
    return (this.o.now ?? Date.now)();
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
    const now = this.now();
    const blocked = (await this.allocation.read()).allocation;
    if (blocked && now < blocked.probeAt) return false;
    const day = utcDay(now);
    const used = (await this.store.read(this.o.route, day)).neurons ?? 0;
    return used + this.worstCase(req) <= this.cap(priority);
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const now = this.now();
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
    const count = (counts: Record<string, number>, when = day) =>
      this.store.add(this.o.route, when, counts).catch(() => undefined);
    const settle = (delta: number) => count({ neurons: delta });
    const probe = await this.claimProbe(now);
    if (typeof probe === 'number') {
      await settle(-held);
      throw new LlmError(
        `${this.name} allowance refused, not yet time to try again`,
        'rate_limit',
        {
          code: 'quota',
          retryAfterMs: probe,
        },
      );
    }
    try {
      const res = await this.inner.chat(req, opts);
      const used = this.spent(res.usage) ?? held;
      await settle(used - held);
      await count({ neurons: used }, utcHour(now));
      if (probe === 'probe')
        await this.allocation.update((s) => void delete s.allocation).catch(() => undefined);
      return { ...res, neurons: used };
    } catch (e) {
      const known = e instanceof LlmError ? e : undefined;
      if (known && ['rate_limit', 'auth', 'bad_request'].includes(known.kind)) {
        await settle(-held); // refused before any inference
        // The provider's allowance, its capacity and an ordinary rate limit are counted apart. Only the first blocks.
        if (known.opts.code === '3036') {
          await count({ allocationRefusals: 1 });
          const retryAfterMs = await this.refused().catch(() => PROBE_FIRST_MS);
          throw new LlmError(known.message, 'rate_limit', { ...known.opts, retryAfterMs });
        }
        if (known.opts.code === '3040') await count({ capacityRefusals: 1 });
        else if (known.opts.status === 429) await count({ rateLimited: 1 });
      } else await count({ neurons: held }, utcHour(now)); // it may have run, so the reservation stays
      throw e;
    }
  }

  /** 'open': nothing was refused. 'probe': this call is the one that tries again. A number: how long until one may. */
  private async claimProbe(now: number): Promise<'open' | 'probe' | number> {
    if (!(await this.allocation.read()).allocation) return 'open';
    // atomic, so two workers cannot both probe
    return this.allocation.update((s) => {
      const a = s.allocation;
      if (!a) return 'open';
      if (now < a.probeAt) return a.probeAt - now;
      a.probeAt = now + probeInterval(a.refusals);
      return 'probe';
    });
  }

  private refused(): Promise<number> {
    const now = this.now();
    return this.allocation.update((s) => {
      const refusals = (s.allocation?.refusals ?? 0) + 1;
      const wait = probeInterval(refusals);
      s.allocation = { since: s.allocation?.since ?? now, refusals, probeAt: now + wait };
      return wait;
    });
  }

  /** Undefined when the provider reported no usage. */
  private spent(u: LlmUsage): number | undefined {
    return u.inputTokens || u.outputTokens
      ? this.neurons(u.inputTokens, u.outputTokens)
      : undefined;
  }
}
