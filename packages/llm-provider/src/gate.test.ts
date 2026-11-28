import { describe, expect, it } from 'vitest';
import { GatedProvider, InMemoryRateStore, RateLimitGate, withPriority } from './gate.js';
import { LlmError, type LlmProvider, type LlmRequest } from './index.js';

const req: LlmRequest = {
  profile: 'fast',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 100,
};
function clock() {
  let t = 1_000_000;
  const waits: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => void (waits.push(ms), (t += ms)),
    waits,
    advance: (ms: number) => void (t += ms),
  };
}

describe('shared LLM rate gate', () => {
  it('interactive calls never wait for the reserve; background calls leave it and wait for the reset', async () => {
    const c = clock();
    const store = new InMemoryRateStore();
    const gate = new RateLimitGate(store, { reserve: 0.3, now: c.now, sleep: c.sleep });
    await gate.observe({ limitTokens: 6000, remainingTokens: 1500, resetTokensMs: 8000 }); // 25% left
    expect(await gate.admit('interactive', req)).toBe(0);
    const waited = await gate.admit('background', req);
    expect(waited).toBeGreaterThanOrEqual(8000); // until Groq's reset
    expect(c.waits).toHaveLength(1);
  });

  it('admissions spend the shared estimate, so concurrent background calls cannot all take the same budget', async () => {
    const c = clock();
    const store = new InMemoryRateStore();
    const gate = new RateLimitGate(store, { reserve: 0.3, now: c.now, sleep: c.sleep });
    await gate.observe({ limitTokens: 1000, remainingTokens: 600, resetTokensMs: 30_000 });
    // each call is estimated at ~100 output + its input: two fit above the 300 reserve, the third must wait
    expect(await gate.admit('background', req)).toBe(0);
    expect(await gate.admit('background', req)).toBe(0);
    expect(await gate.admit('background', req)).toBeGreaterThan(0);
  });

  it('a 429 pauses everyone until retry-after; interactive waits are capped', async () => {
    const c = clock();
    const gate = new RateLimitGate(new InMemoryRateStore(), {
      now: c.now,
      sleep: c.sleep,
      maxInteractiveWaitMs: 20_000,
    });
    await gate.cooldown(5000);
    expect(await gate.admit('interactive', req)).toBeGreaterThanOrEqual(5000);
    await gate.cooldown(120_000);
    expect(await gate.admit('interactive', req)).toBe(20_000); // then it goes anyway; the retry layer handles a 429
  });

  it('a background call never waits forever', async () => {
    const c = clock();
    const store = new InMemoryRateStore();
    const gate = new RateLimitGate(store, {
      now: c.now,
      sleep: c.sleep,
      maxBackgroundWaitMs: 90_000,
    });
    store.s = { limitTokens: 1000, remainingTokens: 0, tokensResetAt: c.now() + 3_600_000 };
    expect(await gate.admit('background', req)).toBe(90_000);
  });

  it('the provider wrapper records headers, turns a 429 into a shared cooldown, and fails open', async () => {
    const c = clock();
    const store = new InMemoryRateStore();
    const gate = new RateLimitGate(store, { now: c.now, sleep: c.sleep });
    let fail = false;
    const seen: Array<string | undefined> = [];
    const inner: LlmProvider = {
      name: 'x',
      chat: async (_r, o) => {
        seen.push(o?.priority);
        if (fail)
          throw new LlmError('429', 'rate_limit', {
            status: 429,
            retryAfterMs: 7000,
            retryable: true,
          });
        return {
          content: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1 },
          model: 'm',
          latencyMs: 1,
          estimatedCostUsd: 0,
          rateLimit: { limitTokens: 6000, remainingTokens: 5000, resetTokensMs: 1000 },
        };
      },
    };
    const p = withPriority(new GatedProvider(inner, gate), 'background');
    await p.chat(req);
    expect(store.s).toMatchObject({ limitTokens: 6000, remainingTokens: 5000 });
    expect(seen).toEqual(['background']);
    fail = true;
    await expect(p.chat(req)).rejects.toThrow('429');
    expect(store.s.cooldownUntil).toBe(c.now() + 7000);
    // the shared state unreachable: the call still goes through
    const broken = new RateLimitGate(
      {
        read: async () => Promise.reject(new Error('redis down')),
        write: async () => undefined,
        spend: async () => undefined,
      },
      { now: c.now, sleep: c.sleep },
    );
    fail = false;
    expect((await new GatedProvider(inner, broken).chat(req)).content).toBe('ok');
  });
});
