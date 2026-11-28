import { describe, expect, it } from 'vitest';
import { FallbackProvider } from './fallback.js';
import { GatedProvider, InMemoryRateStore, RateLimitGate } from './gate.js';
import {
  LlmError,
  RetryingProvider,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from './index.js';

const req: LlmRequest = {
  profile: 'chat',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 50,
};
const ok = (model: string): LlmResponse => ({
  content: `from ${model}`,
  toolCalls: [],
  finishReason: 'stop',
  usage: { inputTokens: 1, outputTokens: 1 },
  model,
  latencyMs: 1,
  estimatedCostUsd: 0,
});
const limited = () =>
  new LlmError('429 tokens per day', 'rate_limit', {
    status: 429,
    retryAfterMs: 1_800_000,
    retryable: true,
  });
function model(name: string, behave: () => 'ok' | 'limited' | 'down') {
  const p = {
    calls: 0,
    name,
    chat: async () => {
      p.calls++;
      const b = behave();
      if (b === 'limited') throw limited();
      if (b === 'down') throw new LlmError('502', 'server', { status: 502, retryable: true });
      return ok(name);
    },
  };
  return p satisfies LlmProvider & { calls: number };
}

describe('model fallback on rate limits', () => {
  it('uses the main model while it has budget', async () => {
    const big = model('120b', () => 'ok');
    const small = model('20b', () => 'ok');
    expect((await new FallbackProvider(big, small).chat(req)).model).toBe('120b');
    expect(small.calls).toBe(0);
  });

  it('a 429 on the main model sends the same request to the fallback; other errors do not', async () => {
    const seen: string[] = [];
    let state: 'limited' | 'down' = 'limited';
    const big = model('120b', () => state);
    const small = model('20b', () => 'ok');
    const p = new FallbackProvider(big, small, { onFallback: (i) => void seen.push(i.reason) });
    expect((await p.chat(req)).model).toBe('20b');
    expect(seen).toEqual(['rate_limited']);
    state = 'down';
    await expect(p.chat(req)).rejects.toThrow('502');
    expect(small.calls).toBe(1);
  });

  it('in production order: one 429 and every later call goes straight to the fallback until the cooldown ends', async () => {
    let t = 0;
    const gate = new RateLimitGate(new InMemoryRateStore(), {
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    const fbGate = new RateLimitGate(new InMemoryRateStore(), {
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    const big = model('120b', () => 'limited');
    const small = model('20b', () => 'ok');
    const llm = new RetryingProvider(
      new FallbackProvider(new GatedProvider(big, gate), new GatedProvider(small, fbGate), {
        primaryBlocked: () => gate.blocked(),
      }),
      { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => undefined },
    );
    for (let i = 0; i < 5; i++) expect((await llm.chat(req)).model).toBe('20b');
    expect(big.calls).toBe(1); // tried once; the 30-minute retry-after is respected without asking again
    t += 1_800_001;
    await llm.chat(req);
    expect(big.calls).toBe(2); // cooldown over: the main model is tried again
  });

  it('both models limited: the rate-limit error reaches the retry layer, then the owner', async () => {
    const big = model('120b', () => 'limited');
    const small = model('20b', () => 'limited');
    await expect(new FallbackProvider(big, small).chat(req)).rejects.toMatchObject({
      kind: 'rate_limit',
    });
  });
});
