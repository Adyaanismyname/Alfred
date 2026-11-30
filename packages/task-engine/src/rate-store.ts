import { Redis } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import {
  neuronsLast24h,
  utcDay,
  type RateState,
  type RateStateStore,
  type UsageStore,
} from '@alfred/llm-provider';

const KEY = 'alfred:llm:capacity';
/** Long enough to carry a daily budget across a quiet day. */
const STATE_TTL_MS = 48 * 3_600_000;
// Write the new state only if nobody changed it since it was read.
const SWAP = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1`;

const parse = (raw: string | null): RateState => (raw ? (JSON.parse(raw) as RateState) : {});

/** One route's capacity, shared by every worker through Redis (the queue's Redis). */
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
  async read(): Promise<RateState> {
    return parse(await this.redis.get(this.key));
  }
  /** Compare-and-swap: concurrent workers cannot both book the same capacity. */
  async update<T>(change: (s: RateState) => T): Promise<T> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const raw = await this.redis.get(this.key);
      const state = parse(raw);
      const result = change(state);
      const next = JSON.stringify(state);
      if ((await this.redis.eval(SWAP, 1, this.key, raw ?? '', next, String(STATE_TTL_MS))) === 1)
        return result;
      await new Promise((r) => setTimeout(r, Math.random() * Math.min(attempt, 20)));
    }
    throw new Error('rate state is too contended');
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
  /** Where neurons were spent in it (see `neuronsLast24h`). */
  neuronsLast24h?: number;
  inFlight: number;
  rate: RateState;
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
        const [today, rolling, inFlight, rate] = await Promise.all([
          this.read(route, utcDay(now)),
          neuronsLast24h(this, route, now),
          this.redis.zcount(`${this.prefix}:inflight:${route}`, now, '+inf'),
          this.redis.get(rateKey(route)),
        ]);
        return {
          route,
          today,
          ...(rolling ? { neuronsLast24h: rolling } : {}),
          inFlight,
          rate: parse(rate),
        };
      }),
    );
  }
  async close() {
    await this.redis.quit().catch(() => undefined);
  }
}
