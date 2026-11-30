import { describe, expect, it } from 'vitest';
import {
  cloudflareProvider,
  FailoverProvider,
  GatedProvider,
  InMemoryRateStore,
  InMemoryUsageStore,
  LlmError,
  NeuronBudgetProvider,
  neuronsLast24h,
  RateLimitGate,
  RetryingProvider,
  uniqueIds,
  type GateOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type Route,
} from './index.js';

const req: LlmRequest = {
  profile: 'chat',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 100,
};
const ok = (model: string, extra: Partial<LlmResponse> = {}): LlmResponse => ({
  content: `from ${model}`,
  toolCalls: [],
  finishReason: 'stop',
  usage: { inputTokens: 10, outputTokens: 5 },
  model,
  latencyMs: 1,
  estimatedCostUsd: 0,
  ...extra,
});
const err = {
  limited: () => new LlmError('429', 'rate_limit', { status: 429, retryAfterMs: 1_800_000 }),
  down: () => new LlmError('502', 'server', { status: 502 }),
  malformed: () => new LlmError('tool_use_failed', 'bad_request', { status: 400 }),
  tooLarge: () => new LlmError('too large', 'bad_request', { status: 413 }),
};

function world(maxWaitMs?: number) {
  let t = Date.UTC(2026, 10, 29, 12);
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  const stats = new InMemoryUsageStore();
  function route(name: string, behave: () => 'ok' | keyof typeof err, capacity: GateOptions = {}) {
    const p = {
      name,
      calls: 0,
      chat: async () => {
        p.calls++;
        const b = behave();
        if (b !== 'ok') throw err[b]();
        return ok(name);
      },
    };
    const gate = new RateLimitGate(new InMemoryRateStore(), { ...clock, ...capacity });
    const r: Route = {
      provider: name,
      model: () => 'm',
      gate: () => gate,
      llm: new GatedProvider(p, gate),
    };
    return Object.assign(r, { p, g: gate });
  }
  const router = (routes: Route[]) =>
    new FailoverProvider(routes, { stats, now: clock.now, maxWaitMs });
  return { route, router, stats, clock, advance: (ms: number) => void (t += ms) };
}
const DAY = '2026-11-29';

describe('provider failover', () => {
  it('uses the preferred provider while it can take the call', async () => {
    const w = world();
    const a = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => 'ok');
    const res = await w.router([a, b]).chat(req);
    expect(res).toMatchObject({ provider: 'groq' });
    expect(res.switches).toBeUndefined();
    expect(b.p.calls).toBe(0);
  });

  it('waits for an earlier provider after a later one refuses, instead of giving up', async () => {
    const w = world();
    const a = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => 'limited');
    await a.g.cooldown(15_000); // longer than switching is worth, shorter than the longest wait
    const res = await w.router([a, b]).chat(req);
    expect(res).toMatchObject({ provider: 'groq', waitedMs: 15_000 });
    expect([a.p.calls, b.p.calls]).toEqual([1, 1]);
  });

  it('a 429 goes straight to the next provider; the first is left alone until its retry-after', async () => {
    const w = world();
    let state: 'ok' | 'limited' = 'limited';
    const a = w.route('groq', () => state);
    const b = w.route('cloudflare', () => 'ok');
    const p = w.router([a, b]);
    const first = await p.chat(req);
    expect(first).toMatchObject({ provider: 'cloudflare' });
    expect(first.switches).toEqual([{ from: 'groq:m', reason: 'rate_limit' }]);
    for (let i = 0; i < 3; i++)
      expect((await p.chat(req)).switches).toEqual([{ from: 'groq:m', reason: 'cooldown' }]);
    expect(a.p.calls).toBe(1);
    state = 'ok';
    w.advance(1_800_001); // recovery
    expect((await p.chat(req)).provider).toBe('groq');
    expect(await w.stats.read('groq:m', DAY)).toMatchObject({
      'failed:rate_limit': 1,
      'switchedFrom:cooldown': 3,
      ok: 1,
    });
  });

  it('a second model of the first provider takes over, and its rejected call still goes to the agent loop', async () => {
    const w = world();
    const big = w.route('groq', () => 'limited');
    const small = Object.assign(
      w.route('groq', () => 'malformed'),
      { model: () => 's' },
    );
    const other = w.route('cloudflare', () => 'ok');
    await expect(w.router([big, small, other]).chat(req)).rejects.toMatchObject({
      kind: 'bad_request',
    });
    expect([big.p.calls, small.p.calls, other.p.calls]).toEqual([1, 1, 0]);
  });

  it('waits longer for a task that has already used tools than for a new message', async () => {
    const w = world();
    const only = w.route('groq', () => 'ok', { limits: { tpm: 1000 } });
    const router = new FailoverProvider([only], { now: w.clock.now });
    await only.g.settle(undefined, { rateLimit: { limitTokens: 1000, remainingTokens: -400 } });
    // about half a minute of refill is needed: more than a new message waits for
    await expect(router.chat(req)).rejects.toMatchObject({ kind: 'rate_limit' });
    const underway: LlmRequest = {
      ...req,
      messages: [
        ...req.messages,
        { role: 'assistant', content: null, toolCalls: [{ id: 'a', name: 't', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'a', content: 'done' },
      ],
    };
    await expect(router.chat(underway)).resolves.toMatchObject({ provider: 'groq' });
  });

  it('asks a model once when two routes resolve to it', async () => {
    const w = world();
    const a = w.route('groq', () => 'down');
    const same = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => 'ok');
    expect((await w.router([a, same, b]).chat(req)).provider).toBe('cloudflare');
    expect(same.p.calls).toBe(0);
  });

  it('skips a provider whose reported budget cannot fit the input until it resets', async () => {
    const w = world();
    const a = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => 'ok');
    await a.g.settle(undefined, { rateLimit: { limitTokens: 8000, remainingTokens: -4000 } });
    expect((await w.router([a, b]).chat(req)).provider).toBe('cloudflare');
    expect(a.p.calls).toBe(0);
  });

  it('an outage opens a breaker that lengthens, then closes on success', async () => {
    const w = world();
    let state: 'ok' | 'down' = 'down';
    const a = w.route('groq', () => state);
    const b = w.route('cloudflare', () => 'ok');
    const p = w.router([a, b]);
    await p.chat(req);
    await p.chat(req); // breaker open: not retried
    expect(a.p.calls).toBe(1);
    w.advance(15_001);
    await p.chat(req); // half-open probe fails: now 30 s
    w.advance(15_001);
    await p.chat(req);
    expect(a.p.calls).toBe(2);
    w.advance(15_001);
    state = 'ok';
    expect((await p.chat(req)).provider).toBe('groq');
    expect((await a.g.peek('interactive', req)).waitMs).toBe(0);
  });

  it('the preferred provider’s rejected request stays with the agent loop; 413 and a stand-in’s rejection move on', async () => {
    const w = world();
    const a = w.route('groq', () => 'malformed');
    const b = w.route('cloudflare', () => 'ok');
    await expect(w.router([a, b]).chat(req)).rejects.toMatchObject({ kind: 'bad_request' });
    expect(b.p.calls).toBe(0);
    const big = w.route('groq', () => 'tooLarge');
    expect((await w.router([big, b]).chat(req)).provider).toBe('cloudflare');
    const x = w.route('groq', () => 'limited');
    const y = w.route('cloudflare', () => 'malformed');
    const z = w.route('spare', () => 'ok');
    expect((await w.router([x, y, z]).chat(req)).provider).toBe('spare');
  });

  it('when nobody can answer, a retryable error reaches the bounded retry layer, and it recovers', async () => {
    const w = world();
    let up = false;
    const a = w.route('groq', () => (up ? 'ok' : 'limited'));
    const b = w.route('cloudflare', () => (up ? 'ok' : 'down'));
    const p = w.router([a, b]);
    const retrying = new RetryingProvider(p, {
      maxAttempts: 4,
      baseDelayMs: 1,
      maxDelayMs: 1,
      sleep: async () => undefined,
    });
    await expect(retrying.chat(req)).rejects.toMatchObject({ retryable: true });
    expect(a.p.calls + b.p.calls).toBeLessThanOrEqual(8); // bounded
    up = true;
    w.advance(300_001); // the breakers close
    expect((await retrying.chat(req)).content).toMatch(/from/);
  });

  it('an unreadable tool call is a failed inference: the next provider answers', async () => {
    for (const bad of [
      { name: 'send', arguments: '{"to":' },
      { name: '', arguments: '{}' },
      { name: 'send', arguments: '"text"' },
    ]) {
      const w = world();
      const gate = new RateLimitGate(new InMemoryRateStore(), w.clock);
      const garbled: Route = {
        provider: 'groq',
        model: () => 'm',
        gate: () => gate,
        llm: {
          name: 'groq',
          chat: async () => ok('g', { content: null, toolCalls: [{ id: 'x', ...bad }] }),
        },
      };
      const cf = w.route('cloudflare', () => 'ok');
      const res = await w.router([garbled, cf]).chat(req);
      expect(res).toMatchObject({
        provider: 'cloudflare',
        switches: [{ from: 'groq:m', reason: 'invalid_response' }],
      });
      expect((await gate.peek('interactive', req)).waitMs).toBe(0); // no breaker
      expect(await w.stats.read('groq:m', DAY)).toMatchObject({ inputTokens: 10 });
    }
    // an empty argument string is a call without arguments
    const w = world();
    const a = w.route('groq', () => 'ok');
    a.llm = {
      name: 'groq',
      chat: async () =>
        ok('g', { content: null, toolCalls: [{ id: 'x', name: 'now', arguments: '' }] }),
    };
    expect((await w.router([a]).chat(req)).toolCalls).toHaveLength(1);
  });

  it('an empty reply goes to the next provider, without benching the one that sent it', async () => {
    const w = world();
    let content: string | null = '  ';
    const gate = new RateLimitGate(new InMemoryRateStore(), w.clock);
    const thinker: Route = {
      provider: 'cloudflare',
      model: () => 'm',
      gate: () => gate,
      llm: { name: 'cloudflare', chat: async () => ok('cf', { content }) },
    };
    const groq = w.route('groq', () => 'ok');
    const res = await w.router([thinker, groq]).chat(req);
    expect(res).toMatchObject({
      provider: 'groq',
      switches: [{ from: 'cloudflare:m', reason: 'invalid_response' }],
    });
    expect((await gate.peek('interactive', req)).waitMs).toBe(0);
    // alone, it is an error the retry layer may try again, never a blank answer
    content = null;
    await expect(w.router([thinker]).chat(req)).rejects.toMatchObject({
      kind: 'invalid_response',
      retryable: true,
    });
  });

  it('never switches after text has been streamed to the caller', async () => {
    const w = world();
    const gate = new RateLimitGate(new InMemoryRateStore(), w.clock);
    const half: Route = {
      provider: 'groq',
      model: () => 'm',
      gate: () => gate,
      llm: {
        name: 'groq',
        chat: async (_r, o) => {
          o?.onTextDelta?.('Hel');
          throw err.down();
        },
      },
    };
    const b = w.route('cloudflare', () => 'ok');
    await expect(w.router([half, b]).chat(req, { onTextDelta: () => undefined })).rejects.toThrow(
      '502',
    );
    expect(b.p.calls).toBe(0);
  });

  it('keeps tool-call ids unique within a run, whatever a provider sends', () => {
    const history: LlmMessage[] = [
      { role: 'assistant', content: null, toolCalls: [{ id: 'call_0', name: 'a', arguments: '' }] },
    ];
    const out = uniqueIds(
      [
        { id: 'call_0', name: 'b', arguments: '' },
        { id: '', name: 'c', arguments: '' },
        { id: 'fc_9', name: 'd', arguments: '' },
      ],
      history,
    );
    expect(new Set([...out.map((c) => c.id), 'call_0']).size).toBe(4);
    expect(out[2]!.id).toBe('fc_9');
  });
});

describe('capacity routing', () => {
  /** Groq: fast, 1000 tokens a minute. Cloudflare: slower, no per-minute budget. */
  function pair(o: { tpm?: number; preferMs?: number; max?: number } = {}) {
    const w = world();
    const groq = w.route('groq', () => 'ok', {
      limits: { tpm: o.tpm ?? 1000 },
      expectedLatencyMs: 1000,
    });
    const cf = w.route('cloudflare', () => 'ok', { expectedLatencyMs: 4000 });
    const router = new FailoverProvider([groq, cf], {
      stats: w.stats,
      now: w.clock.now,
      preferMs: o.preferMs ?? 2000,
    });
    const spend = (remaining: number) =>
      groq.g.settle(undefined, {
        rateLimit: { limitTokens: o.tpm ?? 1000, remainingTokens: remaining },
      });
    return { w, groq, cf, router, spend };
  }
  // 100 expected output tokens plus roughly 20 of input
  const need = 120;

  it('stays on the preferred provider whenever it has capacity, however fast the other is', async () => {
    const t = pair();
    t.cf.gate = () =>
      new RateLimitGate(new InMemoryRateStore(), { ...t.w.clock, expectedLatencyMs: 1 });
    const res = await t.router.chat(req);
    expect(res.provider).toBe('groq');
    expect(res.routing).toMatchObject({ why: 'preferred', priority: 'interactive' });
    expect(res.routing!.estimatedInputTokens).toBeGreaterThan(0);
    expect(res.routing!.considered.map((c) => c.route)).toEqual(['groq:m', 'cloudflare:m']);
  });

  it('waits for the preferred provider when that is still quicker than switching', async () => {
    const t = pair();
    await t.spend(need - 50); // about 3 s of refill; switching costs 4 s - 1 s + 2 s tolerance = 5 s
    const res = await t.router.chat(req);
    expect(res.provider).toBe('groq');
    expect(res.routing!.why).toBe('waited');
    expect(res.waitedMs).toBeGreaterThan(0);
    expect(res.waitedMs).toBeLessThanOrEqual(5000);
    expect(t.cf.p.calls).toBe(0);
  });

  it('switches when the wait would be slower than the other provider, and says why', async () => {
    const t = pair();
    await t.spend(-200); // about 19 s
    const res = await t.router.chat(req);
    expect(res.provider).toBe('cloudflare');
    expect(res.switches).toEqual([{ from: 'groq:m', reason: 'capacity' }]);
    expect(res.routing!.why).toBe('switched:tpm');
    expect(res.routing!.considered[0]).toMatchObject({ skipped: 'tpm', allowedWaitMs: 5000 });
    expect(res.routing!.considered[0]!.waitMs).toBeGreaterThan(5000);
    expect(t.groq.p.calls).toBe(0);
  });

  it('the tolerance is configurable', async () => {
    const t = pair({ preferMs: 60_000 });
    await t.spend(-20);
    expect((await t.router.chat(req)).provider).toBe('groq');
  });

  it('sends a token-heavy call to the other provider and the next small one back', async () => {
    const t = pair();
    const heavy: LlmRequest = {
      ...req,
      messages: [{ role: 'user', content: 'x'.repeat(8000) }],
    };
    const res = await t.router.chat(heavy);
    expect(res.provider).toBe('cloudflare');
    expect(res.routing!.why).toBe('switched:too_large');
    expect((await t.router.chat(req)).provider).toBe('groq');
  });

  it('two concurrent calls with room for one: one stays, one switches', async () => {
    const t = pair({ tpm: need + 20, preferMs: 0 });
    const got = await Promise.all([t.router.chat(req), t.router.chat(req)]);
    expect(got.map((r) => r.provider).sort()).toEqual(['cloudflare', 'groq']);
    expect(t.groq.p.calls).toBe(1);
  });

  it('background work waits for the preferred provider instead of spending the other', async () => {
    const t = pair();
    await t.spend(-200);
    const res = await t.router.chat(req, { priority: 'background' });
    expect(res.provider).toBe('groq');
    expect(res.waitedMs).toBeGreaterThan(5000);
    expect(t.cf.p.calls).toBe(0);
  });

  it('with the other provider’s allowance gone, it waits for the preferred one, then refuses honestly', async () => {
    const t = pair();
    t.cf.hasRoom = async () => false;
    await t.spend(-50); // about 10 s
    expect((await t.router.chat(req)).provider).toBe('groq');
    await t.spend(-2000); // about 2 minutes: more than a chat call waits
    await expect(t.router.chat(req)).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: expect.any(Number),
    });
    expect(t.cf.p.calls).toBe(0);
  });
});

describe('daily neuron allowance', () => {
  const answer = (usage = { inputTokens: 1000, outputTokens: 100 }): LlmProvider => ({
    name: 'cloudflare',
    chat: async () => ok('cf', { usage }),
  });
  const opts = {
    route: 'cloudflare:m',
    limit: 500,
    reserve: 0.5,
    neuronsPerMInput: 100_000,
    neuronsPerMOutput: 1_000_000,
    now: () => Date.UTC(2026, 10, 29, 23),
  };
  const used = async (s: InMemoryUsageStore) => (await s.read('cloudflare:m', DAY)).neurons;

  it('charges what was reported and refuses the call that could pass the limit', async () => {
    const store = new InMemoryUsageStore();
    const p = new NeuronBudgetProvider(answer(), store, opts);
    expect((await p.chat(req)).neurons).toBe(200);
    expect((await p.chat(req)).neurons).toBe(200);
    expect(await used(store)).toBe(400);
    const e = await p.chat(req).catch((x: unknown) => x);
    expect(e).toMatchObject({
      kind: 'rate_limit',
      opts: { code: 'quota', retryAfterMs: 3_600_000 },
    });
    expect(await p.hasRoom(req, 'interactive')).toBe(false);
    expect(await used(store)).toBe(400);
  });

  it('background calls cannot use the share kept for the owner', async () => {
    const store = new InMemoryUsageStore();
    const p = new NeuronBudgetProvider(answer(), store, opts);
    await p.chat(req, { priority: 'background' });
    await expect(p.chat(req, { priority: 'background' })).rejects.toMatchObject({
      opts: { code: 'quota' },
    });
    await expect(p.chat(req)).resolves.toBeTruthy();
  });

  it('keeps the worst-case reservation when usage is unknown or the call may have run', async () => {
    const store = new InMemoryUsageStore();
    const silent = new NeuronBudgetProvider(
      answer({ inputTokens: 0, outputTokens: 0 }),
      store,
      opts,
    );
    const held = silent.worstCase(req);
    await silent.chat(req);
    expect(await used(store)).toBe(held);
    const fails = (e: LlmError) =>
      new NeuronBudgetProvider({ name: 'c', chat: async () => Promise.reject(e) }, store, opts);
    await fails(new LlmError('t', 'timeout'))
      .chat(req)
      .catch(() => undefined);
    expect(await used(store)).toBe(2 * held);
    await fails(err.limited())
      .chat(req)
      .catch(() => undefined); // refused: nothing charged
    expect(await used(store)).toBe(2 * held);
    await fails(new LlmError('spent', 'rate_limit', { code: '3036' }))
      .chat(req)
      .catch(() => undefined); // the allowance refusal is refunded too: only real spend is counted
    expect(await used(store)).toBe(2 * held);
  });

  it('lets a model with a share spend only while the day total is within it', async () => {
    const store = new InMemoryUsageStore();
    const half = new NeuronBudgetProvider(answer(), store, { ...opts, share: 0.5 });
    const day = '2026-11-29';
    await store.add(opts.route, day, { neurons: 250 }); // half of the limit of 500
    expect(await half.hasRoom(req, 'interactive')).toBe(false);
    await expect(half.chat(req)).rejects.toMatchObject({ opts: { code: 'quota' } });
    expect(await new NeuronBudgetProvider(answer(), store, opts).hasRoom(req, 'interactive')).toBe(
      true,
    );
  });

  it('fails closed when the counter is unreachable', async () => {
    let calls = 0;
    const broken = new InMemoryUsageStore();
    broken.reserve = async () => Promise.reject(new Error('redis down'));
    const p = new NeuronBudgetProvider(
      { name: 'c', chat: async () => (calls++, ok('cf')) },
      broken,
      opts,
    );
    await expect(p.chat(req)).rejects.toThrow('redis down');
    expect(calls).toBe(0);
  });
});

describe('an allowance the provider refuses', () => {
  const MIN = 60_000;
  const START = Date.UTC(2026, 10, 29, 23, 50);
  const spentDay = '2026-11-29';

  /** One account, two models, a Cloudflare that answers whatever `says` holds. */
  function account(says: { status: number; code?: number }) {
    let t = START;
    const sent = { calls: 0 };
    const store = new InMemoryUsageStore();
    const allocation = new InMemoryRateStore();
    const model = (m: string) =>
      new NeuronBudgetProvider(
        cloudflareProvider({
          accountId: 'a',
          apiToken: 't',
          model: m,
          fetch: async () => {
            sent.calls++;
            return says.status === 200
              ? Response.json({
                  choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
                  usage: { prompt_tokens: 1000, completion_tokens: 100 },
                })
              : Response.json(
                  { errors: [{ code: says.code, message: 'no' }] },
                  { status: says.status },
                );
          },
        }),
        store,
        {
          route: 'cloudflare',
          limit: 9000,
          neuronsPerMInput: 100_000,
          neuronsPerMOutput: 1_000_000,
          allocation,
          now: () => t,
        },
      );
    const advance = (ms: number) => void (t += ms);
    return { large: model('large'), small: model('small'), store, sent, advance, now: () => t };
  }
  const refusal = (p: LlmProvider) => p.chat(req).catch((e: unknown) => e as LlmError);

  it.each([3036, 4006])(
    'code %i: one request per growing interval, past midnight, until one succeeds',
    async (code) => {
      const says = { status: 429, code } as { status: number; code?: number };
      const a = account(says);
      expect(await refusal(a.large)).toMatchObject({
        kind: 'rate_limit',
        opts: { code: '3036', retryAfterMs: 15 * MIN },
      });
      expect(await a.store.read('cloudflare', spentDay)).toMatchObject({
        neurons: 0,
        allocationRefusals: 1,
      });

      a.advance(11 * MIN); // 00:01 UTC: a new day is not taken to mean a new allowance
      expect(await a.small.hasRoom(req, 'interactive')).toBe(false);
      expect(await refusal(a.small)).toMatchObject({
        opts: { code: 'quota', retryAfterMs: 4 * MIN },
      });
      expect(a.sent.calls).toBe(1);

      a.advance(4 * MIN);
      // two workers at once: exactly one request goes out, and its refusal doubles the interval
      const both = await Promise.all([refusal(a.large), refusal(a.small)]);
      expect(a.sent.calls).toBe(2);
      expect(both[0]).toMatchObject({ opts: { code: '3036', retryAfterMs: 30 * MIN } });
      for (const wait of [30, 60]) {
        a.advance(wait * MIN);
        expect(await refusal(a.large)).toMatchObject({ opts: { retryAfterMs: 60 * MIN } });
      }

      says.status = 200;
      a.advance(60 * MIN);
      await expect(a.large.chat(req)).resolves.toMatchObject({ neurons: 200 });
      expect(await a.small.hasRoom(req, 'interactive')).toBe(true);
      await expect(a.small.chat(req)).resolves.toMatchObject({ neurons: 200 });
      expect(a.sent.calls).toBe(6);
    },
  );

  it.each([
    [3040, 'capacityRefusals'],
    [undefined, 'rateLimited'],
  ])('a 429 with code %s is counted as %s and blocks nothing', async (code, counter) => {
    const a = account({ status: 429, ...(code ? { code } : {}) });
    await refusal(a.large);
    expect(await a.small.hasRoom(req, 'interactive')).toBe(true);
    expect(await a.store.read('cloudflare', spentDay)).toMatchObject({ neurons: 0, [counter]: 1 });
  });

  it('counts the last 24 hours across midnight, beside the UTC day', async () => {
    const a = account({ status: 200 });
    await a.large.chat(req);
    a.advance(20 * MIN); // the next UTC day
    await a.large.chat(req);
    expect((await a.store.read('cloudflare', '2026-11-30')).neurons).toBe(200);
    expect(await neuronsLast24h(a.store, 'cloudflare', a.now())).toBe(400);
    a.advance(25 * 60 * MIN);
    expect(await neuronsLast24h(a.store, 'cloudflare', a.now())).toBe(0);
  });
});

describe('Cloudflare wire format (mocked: the live check is `pnpm eval:providers`)', () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const cf = (reply: () => Response) =>
    cloudflareProvider({
      accountId: 'abc',
      apiToken: 'secret-token',
      model: '@cf/x',
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, body: JSON.parse(init.body as string) });
        return reply();
      }) as unknown as typeof fetch,
    });
  const full: LlmRequest = {
    profile: 'chat',
    maxOutputTokens: 300,
    reasoningEffort: 'low',
    parallelToolCalls: true,
    tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
    messages: [
      { role: 'assistant', content: null, toolCalls: [{ id: 't1', name: 'a', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't1', content: 'result' },
    ],
  };

  it('sends history with tool calls and results, and only parameters the endpoint takes', async () => {
    const res = await cf(() =>
      Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              reasoning_content: 'hidden',
              tool_calls: [{ id: 'z', function: { name: 'a', arguments: '{"x":' } }],
            },
          },
        ],
        usage: {
          prompt_tokens: 7,
          completion_tokens: 3,
          completion_tokens_details: { reasoning_tokens: 2 },
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
    ).chat(full);
    const { url, body } = sent.at(-1)!;
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/abc/ai/v1/chat/completions');
    expect(body).toMatchObject({
      model: '@cf/x',
      max_tokens: 300,
      options: { rejectIfBusy: true },
    });
    for (const k of [
      'reasoning_effort',
      'parallel_tool_calls',
      'tool_choice',
      'max_completion_tokens',
    ])
      expect(body).not.toHaveProperty(k);
    expect(body.messages).toMatchObject([
      { role: 'assistant', content: '', tool_calls: [{ id: 't1' }] },
      { role: 'tool', tool_call_id: 't1' },
    ]);
    // malformed arguments are handed to the harness untouched, which rejects them to the model
    expect(res.toolCalls).toEqual([{ id: 'z', name: 'a', arguments: '{"x":' }]);
    expect(res.usage).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 2,
      cachedInputTokens: 4,
    });
    expect(res.content).toBeNull();
  });

  it.each([
    [429, 3036, 'rate_limit', true],
    [429, 3040, 'rate_limit', true],
    [403, 5035, 'auth', false],
    [400, 5007, 'bad_request', false],
    [500, 1, 'server', true],
    [408, 3007, 'timeout', true],
  ])('maps HTTP %i code %i to %s without leaking the token', async (status, code, kind, retry) => {
    const e = (await cf(() => Response.json({ errors: [{ code, message: 'nope' }] }, { status }))
      .chat(full)
      .catch((x: unknown) => x)) as LlmError;
    expect(e).toMatchObject({ kind, retryable: retry });
    expect(e.message).not.toContain('secret-token');
  });

  it('treats garbage as an invalid response and a dropped connection as such', async () => {
    await expect(cf(() => new Response('<html>')).chat(full)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    await expect(cf(() => Response.json({ choices: [] })).chat(full)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    await expect(
      cf(() => {
        throw new TypeError('fetch failed');
      }).chat(full),
    ).rejects.toMatchObject({ kind: 'connection' });
  });

  it('accumulates a streamed tool call and refuses a stream that ends early', async () => {
    const sse = (...chunks: unknown[]) =>
      new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''));
    const delta = (d: unknown, finish?: string) => ({
      choices: [{ delta: d, finish_reason: finish }],
    });
    const seen: string[] = [];
    const res = await cf(() =>
      sse(
        delta({ content: 'ok' }),
        delta({ tool_calls: [{ index: 0, id: 's', function: { name: 'a', arguments: '{' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls'),
      ),
    ).chat(full, { onTextDelta: (d) => void seen.push(d) });
    expect(res.toolCalls).toEqual([{ id: 's', name: 'a', arguments: '{}' }]);
    expect(seen).toEqual(['ok']);
    await expect(
      cf(() => sse(delta({ content: 'ha' }))).chat(full, { onTextDelta: () => undefined }),
    ).rejects.toMatchObject({ kind: 'server' });
  });
});
