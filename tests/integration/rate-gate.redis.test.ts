import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { RateLimitGate, requestBytes, type LlmRequest } from '@alfred/llm-provider';
import {
  rateKey,
  redisConnectionFromUrl,
  RedisRateStore,
  RedisUsageStore,
} from '@alfred/task-engine';
import { redisDescribe, TEST_REDIS_URL } from '../helpers/db.js';

const req: LlmRequest = {
  profile: 'fast',
  messages: [{ role: 'user', content: 'x' }],
  maxOutputTokens: 200,
};
const COST = Math.ceil(requestBytes(req) / 3.5) + 200;

redisDescribe('LLM rate budget shared between workers (Redis)', () => {
  it('concurrent workers cannot reserve past the daily allowance, and a long cooldown is kept', async () => {
    const prefix = `alfred:test:usage:${randomUUID()}`;
    const route = `cloudflare:${randomUUID()}`;
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const [a, b] = [new RedisUsageStore(conn, prefix), new RedisUsageStore(conn, prefix)];
    const rate = new RedisRateStore(conn, rateKey(route));
    const day = new Date().toISOString().slice(0, 10);
    try {
      const got = await Promise.all(
        Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).reserve(route, day, 100, 1000, 1500)),
      );
      expect(got.filter(Boolean)).toHaveLength(10);
      const done = await a.begin(route);
      await b.add(route, day, { ok: 1, neurons: -50 });
      await b.add(route, new Date().toISOString().slice(0, 13), { neurons: 40 }); // this hour
      await new RateLimitGate(rate).cooldown(3_600_000);
      await rate.update((s) => void (s.failures = 1));
      expect(await b.snapshot()).toMatchObject([
        {
          route,
          inFlight: 1,
          neuronsLast24h: 40,
          today: { neurons: 950, neuronLimit: 1500, ok: 1 },
          rate: { failures: 1, cooldownUntil: expect.any(Number) },
        },
      ]);
      // kept long enough for a daily budget to carry over a quiet day
      const redis = (rate as unknown as { redis: { pttl(k: string): Promise<number> } }).redis;
      expect(await redis.pttl(rateKey(route))).toBeGreaterThan(47 * 3_600_000);
      await done();
      expect((await a.snapshot())[0]!.inFlight).toBe(0);
    } finally {
      await Promise.all([a.close(), b.close(), rate.close()]);
    }
  });

  it('30 concurrent calls from two workers book exactly what fits, and share headers and 429s', async () => {
    const key = `alfred:test:rl:${randomUUID()}`;
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const [s1, s2] = [new RedisRateStore(conn, key), new RedisRateStore(conn, key)];
    const t = Date.now(); // frozen: nothing refills during the test
    const opts = { now: () => t, limits: { tpm: COST * 10, tpd: COST * 1000 } };
    const worker1 = new RateLimitGate(s1, opts);
    const worker2 = new RateLimitGate(s2, opts);
    try {
      const got = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          (i % 2 ? worker1 : worker2).admit('interactive', req, undefined, 0),
        ),
      );
      expect(got.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
      const state = await s2.read();
      expect(state.buckets!.tpm!.level).toBe(0);
      expect(state.buckets!.tpd!.level).toBe(COST * 990);
      expect(Object.keys(state.open!)).toHaveLength(10);
      // worker 1 settles a call with Groq's headers; worker 2 sees them
      const ticket = Object.keys(state.open!)[0]!;
      await worker1.settle(ticket, {
        usage: { inputTokens: 5, outputTokens: 5 },
        rateLimit: { limitTokens: 8000, remainingTokens: 6000 },
      });
      expect((await s2.read()).buckets!.tpm).toMatchObject({
        limit: 8000,
        level: 6000 - COST * 9,
        reported: true,
      });
      // a 429 on worker 1 pauses worker 2 too
      await worker1.cooldown(30_000);
      expect(await worker2.peek('interactive', req)).toMatchObject({ limit: 'cooldown' });
    } finally {
      await Promise.all([s1.close(), s2.close()]);
    }
  });
});
