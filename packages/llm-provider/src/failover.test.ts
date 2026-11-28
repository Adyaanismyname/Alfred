import { describe, expect, it } from 'vitest';
import {
  cloudflareProvider,
  FailoverProvider,
  GatedProvider,
  InMemoryRateStore,
  InMemoryUsageStore,
  LlmError,
  NeuronBudgetProvider,
  RateLimitGate,
  RetryingProvider,
  uniqueIds,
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
  function route(name: string, behave: () => 'ok' | keyof typeof err) {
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
    const gate = new RateLimitGate(new InMemoryRateStore(), clock);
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

  it('skips a provider whose reported budget cannot fit the input until it resets', async () => {
    const w = world();
    const a = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => 'ok');
    await a.g.observe({ limitTokens: 8000, remainingTokens: 5, resetTokensMs: 30_000 });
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
    expect(await a.g.delayMs('interactive', req)).toBe(0);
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
    expect((await retrying.chat(req)).content).toMatch(/from/);
  });

  it('offers calls with tools to the tools provider first, and everything else to the primary', async () => {
    const w = world();
    let cf: 'ok' | 'malformed' = 'ok';
    const a = w.route('groq', () => 'ok');
    const b = w.route('cloudflare', () => cf);
    const p = new FailoverProvider([a, b], { toolsFirst: 'cloudflare', now: w.clock.now });
    const withTools = { ...req, tools: [{ name: 't', description: 'd', parameters: {} }] };
    expect((await p.chat(withTools)).provider).toBe('cloudflare');
    expect((await p.chat(req)).provider).toBe('groq');
    cf = 'malformed'; // a rejected request there does not fail the run: the primary takes it
    const res = await p.chat(withTools);
    expect(res).toMatchObject({
      provider: 'groq',
      switches: [{ from: 'cloudflare:m', reason: 'bad_request' }],
    });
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
    expect(await gate.delayMs('interactive', req)).toBe(0);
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
      .catch(() => undefined);
    expect(await used(store)).toBe(500);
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
