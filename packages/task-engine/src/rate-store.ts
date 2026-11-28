import { Redis } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import type { RateLimitState, RateStateStore } from '@alfred/llm-provider';

const KEY = 'alfred:llm:ratelimit';
const FIELDS = [
  'cooldownUntil',
  'limitTokens',
  'remainingTokens',
  'tokensResetAt',
  'limitRequests',
  'remainingRequests',
  'requestsResetAt',
] as const;
// Take an estimate off the shared budget atomically, only where a budget is known.
const SPEND = `
if redis.call('HEXISTS', KEYS[1], 'remainingTokens') == 1 then redis.call('HINCRBY', KEYS[1], 'remainingTokens', -tonumber(ARGV[1])) end
if redis.call('HEXISTS', KEYS[1], 'remainingRequests') == 1 then redis.call('HINCRBY', KEYS[1], 'remainingRequests', -1) end
return 1`;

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
    const h = await this.redis.hgetall(this.key);
    const out: RateLimitState = {};
    for (const f of FIELDS) if (h[f] !== undefined) out[f] = Number(h[f]);
    return out;
  }
  async write(s: RateLimitState): Promise<void> {
    const kv = Object.entries(s).flatMap(([k, v]) =>
      v === undefined ? [] : [k, String(Math.round(v))],
    );
    if (!kv.length) return;
    await this.redis
      .multi()
      .hset(this.key, ...kv)
      .pexpire(this.key, 15 * 60_000)
      .exec();
  }
  async spend(tokens: number): Promise<void> {
    await this.redis.eval(SPEND, 1, this.key, String(Math.max(0, Math.round(tokens))));
  }
  async close() {
    await this.redis.quit().catch(() => undefined);
  }
}
