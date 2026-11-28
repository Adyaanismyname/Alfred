import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { RateLimitGate, type LlmRequest } from '@alfred/llm-provider';
import { redisConnectionFromUrl, RedisRateStore } from '@alfred/task-engine';
import { redisDescribe, TEST_REDIS_URL } from '../helpers/db.js';

const req: LlmRequest = {
  profile: 'fast',
  messages: [{ role: 'user', content: 'x' }],
  maxOutputTokens: 200,
};

redisDescribe('LLM rate budget shared between workers (Redis)', () => {
  it("one worker's view of Groq's budget and 429s holds back the other's background calls, not interactive ones", async () => {
    const key = `alfred:test:rl:${randomUUID()}`;
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const [s1, s2] = [new RedisRateStore(conn, key), new RedisRateStore(conn, key)];
    const waits: Array<{ priority: string; reason: string }> = [];
    let t = Date.now(); // one clock for both "workers"; sleeping advances it
    const opts = {
      now: () => t,
      sleep: async (ms: number) => void (t += ms),
      maxBackgroundWaitMs: 5000,
      onWait: (i: { priority: string; reason: string }) => void waits.push(i),
    };
    const worker1 = new RateLimitGate(s1, opts);
    const worker2 = new RateLimitGate(s2, opts);
    try {
      // worker 1 sees Groq report a nearly spent minute
      await worker1.observe({ limitTokens: 6000, remainingTokens: 1200, resetTokensMs: 20_000 });
      expect(await s2.read()).toMatchObject({ limitTokens: 6000, remainingTokens: 1200 });
      // worker 2: the owner's request goes now, a briefing waits for the reset
      expect(await worker2.admit('interactive', req)).toBe(0);
      waits.length = 0;
      await worker2.admit('background', req);
      expect(waits[0]).toMatchObject({ priority: 'background', reason: 'reserve' });
      // concurrent admissions spend the shared estimate atomically
      const before = (await s1.read()).remainingTokens!;
      await Promise.all([worker1.admit('interactive', req), worker2.admit('interactive', req)]);
      expect((await s1.read()).remainingTokens).toBeLessThan(before - 400);
      // a 429 on worker 1 pauses worker 2 too
      await worker1.cooldown(30_000);
      waits.length = 0;
      await worker2.admit('interactive', req);
      expect(waits[0]).toMatchObject({ priority: 'interactive', reason: 'cooldown' });
    } finally {
      await s1.close();
      await s2.close();
    }
  });
});
