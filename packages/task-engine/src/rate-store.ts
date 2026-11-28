import { Redis } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import {
  utcDay,
  type RateLimitState,
  type RateStateStore,
  type UsageStore,
} from '@alfred/llm-provider';

const KEY = 'alfred:llm:ratelimit';
const FIELDS = [
  'cooldownUntil',
  'limitTokens',
  'remainingTokens',
  'tokensResetAt',
  'limitRequests',
  'remainingRequests',
  'requestsResetAt',
  'failures',
] as const;
// Take an estimate off the shared budget atomically, only where a budget is known.
const SPEND = `
if redis.call('HEXISTS', KEYS[1], 'remainingTokens') == 1 then redis.call('HINCRBY', KEYS[1], 'remainingTokens', -tonumber(ARGV[1])) end
if redis.call('HEXISTS', KEYS[1], 'remainingRequests') == 1 then redis.call('HINCRBY', KEYS[1], 'remainingRequests', -1) end
return 1`;

function toState(h: Record<string, string>): RateLimitState {
  const out: RateLimitState = {};
  for (const f of FIELDS) if (h[f] !== undefined) out[f] = Number(h[f]);
  return out;
}

/** The LLM provider's budget as last reported, shared by every worker through Redis (the queue's Redis). */
export class RedisRateStore implements RateStateStore {
  private readonly redis: Redis;
  constructor(
    connection: ConnectionOptions,
    private readonly key = KEY,
  ) {
    this.redis = new Redis({
      ...(connection as object),
      maxRetriesPerRequest: 1,
      lazyConnect: false,
    });
    this.redis.on('error', () => undefined); // the gate fails open; the queue reports Redis problems
  }
  async read(): Promise<RateLimitState> {
    return toState(await this.redis.hgetall(this.key));
  }
  async write(s: RateLimitState): Promise<void> {
    const kv = Object.entries(s).flatMap(([k, v]) =>
      v === undefined ? [] : [k, String(Math.round(v))],
    );
    if (!kv.length) return;
    // keep the state at least as long as a cooldown in it
    const ttl = Math.max(15 * 60_000, (s.cooldownUntil ?? 0) - Date.now() + 60_000);
    await this.redis
      .multi()
      .hset(this.key, ...kv)
      .pexpire(this.key, Math.round(ttl), 'NX')
      .pexpire(this.key, Math.round(ttl), 'GT')
      .exec();
  }
  async spend(tokens: number): Promise<void> {
    await this.redis.eval(SPEND, 1, this.key, String(Math.max(0, Math.round(tokens))));
  }
  async close() {
    await this.redis.quit().catch(() => undefined);
  }
}

const USAGE = 'alfred:llm:usage';
/** Daily counters are kept long enough to read yesterday's. */
const USAGE_TTL_S = 8 * 86_400;
/** A request that never reported back (crashed worker) stops counting as in flight after this. */
const IN_FLIGHT_MS = 5 * 60_000;
const RESERVE = `
redis.call('HSET', KEYS[1], 'neuronLimit', ARGV[3])
redis.call('EXPIRE', KEYS[1], ARGV[4])
local used = tonumber(redis.call('HGET', KEYS[1], 'neurons') or '0')
if used + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
redis.call('HINCRBY', KEYS[1], 'neurons', ARGV[1])
return 1`;

export const rateKey = (route: string) => `${KEY}:${route}`;

export interface RouteSnapshot {
  route: string;
  today: Record<string, number>;
  inFlight: number;
  rate: RateLimitState;
}

/** Per-provider daily usage and allowance, shared by every worker and read by the diagnostics API. */
export class RedisUsageStore implements UsageStore {
  private readonly redis: Redis;
  constructor(
    connection: ConnectionOptions,
    private readonly prefix = USAGE,
  ) {
    this.redis = new Redis({
      ...(connection as object),
      maxRetriesPerRequest: 1,
      lazyConnect: false,
    });
    this.redis.on('error', () => undefined);
  }
  private key(route: string, day: string) {
    return `${this.prefix}:${day}:${route}`;
  }
  async reserve(route: string, day: string, units: number, cap: number, limit: number) {
    await this.redis.sadd(`${this.prefix}:routes`, route);
    const args = [units, cap, limit, USAGE_TTL_S].map((n) => String(Math.round(n)));
    return (await this.redis.eval(RESERVE, 1, this.key(route, day), ...args)) === 1;
  }
  async add(route: string, day: string, counts: Record<string, number>) {
    const m = this.redis.multi().sadd(`${this.prefix}:routes`, route);
    for (const [f, v] of Object.entries(counts)) m.hincrby(this.key(route, day), f, Math.round(v));
    await m.expire(this.key(route, day), USAGE_TTL_S).exec();
  }
  async read(route: string, day: string) {
    const h = await this.redis.hgetall(this.key(route, day));
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Number(v)]));
  }
  async begin(route: string) {
    const key = `${this.prefix}:inflight:${route}`;
    const id = crypto.randomUUID();
    await this.redis
      .multi()
      .zadd(key, Date.now() + IN_FLIGHT_MS, id)
      .pexpire(key, IN_FLIGHT_MS)
      .exec();
    return async () => void (await this.redis.zrem(key, id));
  }
  /** Everything known about every route that has been used. */
  async snapshot(now = Date.now()): Promise<RouteSnapshot[]> {
    const routes = (await this.redis.smembers(`${this.prefix}:routes`)).sort();
    return Promise.all(
      routes.map(async (route) => {
        const [today, inFlight, rate] = await Promise.all([
          this.read(route, utcDay(now)),
          this.redis.zcount(`${this.prefix}:inflight:${route}`, now, '+inf'),
          this.redis.hgetall(rateKey(route)),
        ]);
        return { route, today, inFlight, rate: toState(rate) };
      }),
    );
  }
  async close() {
    await this.redis.quit().catch(() => undefined);
  }
}
