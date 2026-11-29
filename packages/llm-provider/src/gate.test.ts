import { describe, expect, it } from 'vitest';
import {
  GatedProvider,
  InMemoryRateStore,
  RateLimitGate,
  requestBytes,
  withPriority,
  type GateOptions,
} from './gate.js';
import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from './index.js';

const req: LlmRequest = {
  profile: 'fast',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 100,
};
/** Input estimate of `req` before any measurement, plus its capped output. */
const COST = Math.ceil(requestBytes(req) / 3.5) + 100;

function world(o: GateOptions = {}) {
  let t = 1_000_000;
  const waits: number[] = [];
  const clock = {
    now: () => t,
    sleep: async (ms: number) => void (waits.push(ms), (t += ms)),
  };
  const store = new InMemoryRateStore();
  const gate = new RateLimitGate(store, { reserve: 0.3, ...clock, ...o });
  return { gate, store, waits, clock, advance: (ms: number) => void (t += ms) };
}
const level = (w: ReturnType<typeof world>, r: 'tpm' | 'tpd' | 'rpm' | 'rpd') =>
  w.store.s.buckets![r]!.level;
const ok = (extra: Partial<LlmResponse> = {}): LlmResponse => ({
  content: 'ok',
  toolCalls: [],
  finishReason: 'stop',
  usage: { inputTokens: 20, outputTokens: 10 },
  model: 'm',
  latencyMs: 500,
  estimatedCostUsd: 0,
  ...extra,
});

describe('the estimate', () => {
  it('counts system prompt, history, tool calls and results, tool schemas and the expected reply', async () => {
    const w = world({ expectedOutputTokens: 400 });
    const small = (await w.gate.peek('interactive', { ...req, maxOutputTokens: 2000 })).estimate;
    const big: LlmRequest = {
      ...req,
      maxOutputTokens: 2000,
      messages: [
        { role: 'system', content: 's'.repeat(3500) },
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'c', name: 't', arguments: 'a'.repeat(700) }],
        },
        { role: 'tool', toolCallId: 'c', content: 'r'.repeat(3500) },
      ],
      tools: [{ name: 't', description: 'd'.repeat(3500), parameters: { type: 'object' } }],
    };
    const e = (await w.gate.peek('interactive', big)).estimate;
    expect(e.inputTokens - small.inputTokens).toBeGreaterThan((3500 * 3 + 700) / 3.5);
    expect(e.outputTokens).toBe(400); // expected, not the 2000 limit
    expect((await w.gate.peek('interactive', req)).estimate.outputTokens).toBe(100); // never above it
    // non-Latin text costs more tokens per character: bytes are counted
    const urdu = { ...req, messages: [{ role: 'user' as const, content: 'ہ'.repeat(100) }] };
    expect(requestBytes(urdu)).toBeGreaterThan(200);
  });

  it('is corrected by what the provider reports', async () => {
    const w = world({ expectedLatencyMs: 9000 });
    expect((await w.gate.peek('interactive', req)).latencyMs).toBe(9000);
    const a = await w.gate.admit('interactive', req);
    await w.gate.settle(a.ticket, {
      usage: { inputTokens: 100, outputTokens: 40 },
      latencyMs: 700,
      bytes: 500,
    });
    const p = await w.gate.peek('interactive', req);
    expect(p.estimate.inputTokens).toBe(Math.ceil(requestBytes(req) / 5));
    expect(p.estimate.outputTokens).toBe(40);
    expect(p.latencyMs).toBe(700);
  });
});

describe('capacity booking', () => {
  it('concurrent calls each take their own share and queue behind one another', async () => {
    const w = world({ limits: { tpm: COST * 2 } });
    const admitted = await Promise.all(
      [1, 2, 3, 4].map(() =>
        new RateLimitGate(w.store, {
          limits: { tpm: COST * 2 },
          now: () => 1_000_000,
          sleep: async () => undefined,
        }).admit('interactive', req, undefined, 120_000),
      ),
    );
    expect(admitted).toHaveLength(4);
    expect(level(w, 'tpm')).toBe(-COST * 2); // the last two are booked ahead
    expect((await w.gate.peek('interactive', req)).waitMs).toBe(90_000); // three more halves of a minute
    expect(new Set(admitted.map((a) => a.ticket)).size).toBe(4);
  });

  it('refuses, booking nothing, when the wait is longer than the caller accepts', async () => {
    const w = world({ limits: { tpm: COST } });
    await w.gate.admit('interactive', req);
    const before = level(w, 'tpm');
    await expect(w.gate.admit('interactive', req, undefined, 1000)).rejects.toMatchObject({
      kind: 'rate_limit',
      opts: { code: 'capacity', retryAfterMs: 60_000 },
    });
    expect(level(w, 'tpm')).toBe(before);
  });

  it('refills continuously, and tracks requests and the day as well as the minute', async () => {
    const w = world({ limits: { tpm: COST * 10, rpm: 30, tpd: COST * 2, rpd: 1000 } });
    await w.gate.admit('interactive', req);
    await w.gate.admit('interactive', req);
    const day = await w.gate.peek('interactive', req);
    expect(day.limit).toBe('tpd');
    expect(day.waitMs).toBe(43_200_000); // half the day's tokens come back in half a day
    w.advance(43_200_000);
    expect((await w.gate.peek('interactive', req)).waitMs).toBe(0);

    const r = world({ limits: { rpm: 2 } });
    await r.gate.admit('interactive', req);
    await r.gate.admit('interactive', req);
    expect(await r.gate.peek('interactive', req)).toMatchObject({ waitMs: 30_000, limit: 'rpm' });
  });

  it('a request that can never fit is refused as too large', async () => {
    for (const o of [{ limits: { tpm: 10 } }, { maxRequestTokens: 50 }]) {
      const w = world(o);
      expect(await w.gate.peek('interactive', req)).toMatchObject({
        waitMs: Infinity,
        limit: 'too_large',
      });
      await expect(w.gate.admit('interactive', req)).rejects.toMatchObject({
        kind: 'bad_request',
        opts: { status: 413 },
      });
    }
  });

  it('does not rule a route out on the expected reply or a small estimating error', async () => {
    const w = world({ limits: { tpm: 8000 } });
    // what one background call left behind in production: a long reply expected, and fewer bytes per token
    w.store.s.outputTokens = 700;
    w.store.s.bytesPerToken = 3.48;
    const sized = (bytes: number): LlmRequest => ({
      ...req,
      maxOutputTokens: 2048,
      messages: [{ role: 'user', content: 'x'.repeat(bytes) }],
    });
    // about 7,900 and 8,600 input tokens: either may well fit, and the provider answers 413 if not
    for (const bytes of [27_400, 30_000])
      expect(await w.gate.peek('interactive', sized(bytes))).toMatchObject({ waitMs: 0 });
    expect(await w.gate.peek('interactive', sized(40_000))).toMatchObject({ limit: 'too_large' });
    // it books the whole minute, so the next call waits
    await w.gate.admit('interactive', sized(27_400));
    expect((await w.gate.peek('interactive', sized(27_400))).waitMs).toBeGreaterThan(30_000);
  });

  it('background calls leave the reserve, never book ahead, and never wait forever', async () => {
    const w = world({ limits: { tpm: COST * 4 }, maxBackgroundWaitMs: 90_000 });
    await w.gate.admit('background', req);
    await w.gate.admit('background', req); // half left: a third would dip into the 30 % kept back
    expect((await w.gate.peek('interactive', req)).waitMs).toBe(0);
    const b = await w.gate.admit('background', req);
    expect(b.waitedMs).toBeGreaterThan(0);
    expect(level(w, 'tpm')).toBeGreaterThanOrEqual(COST * 4 * 0.3 - 1);
    await w.gate.cooldown(3_600_000);
    const before = level(w, 'tpm');
    await expect(w.gate.admit('background', req)).rejects.toMatchObject({ kind: 'rate_limit' });
    expect(level(w, 'tpm')).toBe(before);
  });

  it('settles on real usage: cached input is not charged, refusals are returned, unknown outcomes stand', async () => {
    const w = world({ limits: { tpm: 10_000, tpd: 100_000, rpd: 100 } });
    const a = await w.gate.admit('interactive', req);
    await w.gate.settle(a.ticket, {
      usage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 50 },
    });
    expect(level(w, 'tpm')).toBe(10_000 - 450);
    expect(level(w, 'tpd')).toBe(100_000 - 450);

    const b = await w.gate.admit('interactive', req);
    await w.gate.settle(b.ticket, { refused: true });
    expect(level(w, 'tpd')).toBe(100_000 - 450);
    expect(level(w, 'rpd')).toBe(99);

    const { estimate } = await w.gate.peek('interactive', req); // now uses the measured reply size
    const c = await w.gate.admit('interactive', req);
    await w.gate.settle(c.ticket, {}); // timed out: it may have run
    expect(level(w, 'tpd')).toBe(100_000 - 450 - estimate.inputTokens - estimate.outputTokens);
  });

  it('the provider’s headers outrank the arithmetic, minus calls still in flight; late answers are ignored', async () => {
    const w = world({ limits: { tpm: 8000, rpd: 1000 } });
    const first = await w.gate.admit('interactive', req);
    const second = await w.gate.admit('interactive', req);
    await w.gate.settle(second.ticket, {
      usage: { inputTokens: 10, outputTokens: 10 },
      rateLimit: {
        limitTokens: 8000,
        remainingTokens: 3000,
        limitRequests: 1000,
        remainingRequests: 900,
      },
    });
    expect(level(w, 'tpm')).toBe(3000 - COST); // `first` has not reported back yet
    expect(level(w, 'rpd')).toBe(899);
    await w.gate.settle(first.ticket, {
      usage: { inputTokens: 10, outputTokens: 10 },
      rateLimit: { limitTokens: 8000, remainingTokens: 7900 },
    });
    expect(level(w, 'tpm')).toBeLessThan(3000 + 1); // the older answer did not overwrite the newer one
  });

  it('a booking cancelled while waiting is given back', async () => {
    const w = world({
      limits: { tpm: COST },
      sleep: async () => Promise.reject(new LlmError('cancelled', 'cancelled')),
    });
    await w.gate.admit('interactive', req);
    await expect(w.gate.admit('interactive', req, undefined, 120_000)).rejects.toMatchObject({
      kind: 'cancelled',
    });
    expect(level(w, 'tpm')).toBe(0);
  });
});

describe('the provider wrapper', () => {
  it('a 429 pauses everyone until retry-after, and an unreachable store does not block calls', async () => {
    const w = world({ limits: { tpm: 6000 } });
    let fail = false;
    const seen: Array<string | undefined> = [];
    const inner: LlmProvider = {
      name: 'x',
      chat: async (_r, o) => {
        seen.push(o?.priority);
        if (fail) throw new LlmError('429', 'rate_limit', { status: 429, retryAfterMs: 7000 });
        return ok({ rateLimit: { limitTokens: 6000, remainingTokens: 5000 } });
      },
    };
    const p = withPriority(new GatedProvider(inner, w.gate), 'background');
    await p.chat(req);
    expect(level(w, 'tpm')).toBe(5000);
    expect(seen).toEqual(['background']);
    fail = true;
    await expect(p.chat(req)).rejects.toThrow('429');
    expect(w.store.s.cooldownUntil).toBe(w.clock.now() + 7000);
    // the wait is reported on the response
    fail = false;
    expect((await new GatedProvider(inner, w.gate).chat(req)).waitedMs).toBeGreaterThanOrEqual(
      7000,
    );

    const down = async () => Promise.reject(new Error('redis down'));
    const broken = new RateLimitGate({ read: down, update: down });
    expect((await new GatedProvider(inner, broken).chat(req)).content).toBe('ok');
  });
});
