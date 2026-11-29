import { describe, expect, it, vi } from 'vitest';
import { RateLimitError, APIConnectionTimeoutError, AuthenticationError } from 'groq-sdk';
import { LlmError, RetryingProvider, type LlmRequest } from './index.js';
import { cloudflareConfig } from './cloudflare.js';
import { OpenAiCompatibleProvider } from './openai.js';
import { classifyGroqError, GroqProvider, toGroqMessages, type GroqLike } from './groq.js';
import { ScriptedProvider } from './testing.js';

const req: LlmRequest = {
  profile: 'fast',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 100,
};
const pricing = {
  fast: { inputPerMTokUsd: 1, outputPerMTokUsd: 2 },
  reasoning: { inputPerMTokUsd: 3, outputPerMTokUsd: 4 },
};
const models = { fast: 'm-fast', reasoning: 'm-reason' };

describe('RetryingProvider', () => {
  const opts = (sleep = vi.fn(async () => {})) => ({
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 5000,
    sleep,
    random: () => 1,
  });

  it('retries retryable errors with exponential backoff and honours retry-after', async () => {
    const sleep = vi.fn(async () => {});
    const inner = new ScriptedProvider([
      { error: new LlmError('rl', 'rate_limit', { retryAfterMs: 1500 }) },
      { error: new LlmError('s', 'server') },
      { text: 'ok' },
    ]);
    const r = await new RetryingProvider(inner, opts(sleep)).chat(req);
    expect(r.content).toBe('ok');
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([1500, 200]);
  });
  it('does not retry non-retryable errors', async () => {
    const inner = new ScriptedProvider([
      { error: new LlmError('bad', 'bad_request') },
      { text: 'never' },
    ]);
    await expect(new RetryingProvider(inner, opts()).chat(req)).rejects.toMatchObject({
      kind: 'bad_request',
    });
    expect(inner.requests).toHaveLength(1);
  });
  it('gives up after maxAttempts', async () => {
    const inner = new ScriptedProvider(
      Array.from({ length: 5 }, () => ({ error: new LlmError('rl', 'rate_limit') })),
    );
    await expect(new RetryingProvider(inner, opts()).chat(req)).rejects.toMatchObject({
      kind: 'rate_limit',
    });
    expect(inner.requests).toHaveLength(3);
  });
});

describe('classifyGroqError', () => {
  it('maps SDK errors to structured kinds', () => {
    const rl = classifyGroqError(
      new RateLimitError(429, {}, 'slow', new Headers({ 'retry-after': '2' })),
    );
    expect(rl).toMatchObject({ kind: 'rate_limit', retryable: true, retryAfterMs: 2000 });
    expect(classifyGroqError(new AuthenticationError(401, {}, 'no', new Headers()))).toMatchObject({
      kind: 'auth',
      retryable: false,
    });
    expect(classifyGroqError(new APIConnectionTimeoutError())).toMatchObject({
      kind: 'timeout',
      retryable: true,
    });
    expect(classifyGroqError(new Error('weird'))).toMatchObject({
      kind: 'invalid_response',
      retryable: false,
    });
  });
});

describe('GroqProvider', () => {
  const mk = (
    create: GroqLike['chat']['completions']['create'],
    list = async () => ({ data: [{ id: 'm-fast', active: true }] }),
  ) =>
    new GroqProvider({
      apiKey: 'k',
      models,
      pricing,
      client: { chat: { completions: { create } }, models: { list } },
    });

  it('preserves tool-call ids and ordering in messages', () => {
    const out = toGroqMessages([
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          { id: 'a', name: 't', arguments: '{}' },
          { id: 'b', name: 't', arguments: '{"x":1}' },
        ],
      },
      { role: 'tool', toolCallId: 'a', content: 'r1' },
      { role: 'tool', toolCallId: 'b', content: 'r2' },
    ]) as Array<{ tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    expect(out[0]!.tool_calls!.map((c) => c.id)).toEqual(['a', 'b']);
    expect(out.slice(1).map((m) => m.tool_call_id)).toEqual(['a', 'b']);
  });

  it('parses a non-streaming tool-call response, usage and estimated cost', async () => {
    const create = vi.fn(async () => ({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: [
              { id: 'c1', function: { name: 'system_get_time', arguments: '{}' } },
              { id: 'c2', function: { name: 'x_y', arguments: '{"a":1}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 },
    }));
    const r = await mk(create).chat({
      ...req,
      tools: [
        {
          name: 'system_get_time',
          description: 'd',
          parameters: { type: 'object', properties: {} },
        },
      ],
    });
    expect(r.toolCalls.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(r.finishReason).toBe('tool_calls');
    expect(r.estimatedCostUsd).toBeCloseTo(2); // 1M*1 + 0.5M*2
    const body = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(body.model).toBe('m-fast');
    expect(body.max_completion_tokens).toBe(100);
    expect(body.parallel_tool_calls).toBe(true);
  });

  it('accumulates streamed text and fragmented tool-call deltas', async () => {
    async function* chunks() {
      yield { choices: [{ delta: { content: 'Hel' } }] };
      yield { choices: [{ delta: { content: 'lo' } }] };
      yield {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'c1', function: { name: 'system_', arguments: '{"tim' } },
              ],
            },
          },
        ],
      };
      yield {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { name: 'get_time', arguments: 'ezone":"UTC"}' } },
              ],
            },
          },
        ],
      };
      yield {
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        x_groq: { usage: { prompt_tokens: 10, completion_tokens: 5 } },
      };
    }
    const deltas: string[] = [];
    const r = await mk(vi.fn(async () => chunks())).chat(req, {
      onTextDelta: (d) => deltas.push(d),
    });
    expect(deltas.join('')).toBe('Hello');
    expect(r.toolCalls).toEqual([
      { id: 'c1', name: 'system_get_time', arguments: '{"timezone":"UTC"}' },
    ]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it('classifies failures thrown by the SDK', async () => {
    const p = mk(
      vi.fn(async () => {
        throw new RateLimitError(429, {}, 'x', new Headers());
      }),
    );
    await expect(p.chat(req)).rejects.toMatchObject({ kind: 'rate_limit' });
  });

  it('validates that configured models exist', async () => {
    const res = await mk(vi.fn()).validateModels();
    expect(res).toEqual([
      { profile: 'fast', model: 'm-fast', available: true },
      { profile: 'reasoning', model: 'm-reason', available: false },
    ]);
  });
});

describe('the chat profile', () => {
  const reply = {
    choices: [{ finish_reason: 'stop', message: { content: 'hi', tool_calls: [] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
  const run = async (
    cfgModels: Record<string, string>,
    cfgPricing: Record<string, { inputPerMTokUsd: number; outputPerMTokUsd: number }>,
  ) => {
    const create = vi.fn(async () => reply);
    const p = new GroqProvider({
      apiKey: 'k',
      models: cfgModels as never,
      pricing: cfgPricing as never,
      client: {
        chat: { completions: { create } },
        models: { list: async () => ({ data: [] }) },
      } as never,
    });
    const r = await p.chat({
      profile: 'chat',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 50,
    });
    return { used: (create.mock.calls[0] as unknown as [{ model: string }])[0].model, r, p };
  };
  const price = (n: number) => ({ inputPerMTokUsd: n, outputPerMTokUsd: n });

  it('uses its own model and price when configured', async () => {
    const { used, r } = await run(
      { fast: 'small', reasoning: 'big', chat: 'conv' },
      { fast: price(1), reasoning: price(2), chat: price(10) },
    );
    expect(used).toBe('conv');
    expect(r.estimatedCostUsd).toBeCloseTo((10 * 10 + 5 * 10) / 1e6, 10);
  });
  it('falls back to the reasoning model and its price when no chat model is configured', async () => {
    const { used, r, p } = await run(
      { fast: 'small', reasoning: 'big' },
      { fast: price(1), reasoning: price(2) },
    );
    expect(used).toBe('big');
    expect(r.estimatedCostUsd).toBeCloseTo((10 * 2 + 5 * 2) / 1e6, 10);
    expect((await p.validateModels()).map((m) => m.profile).sort()).toEqual(['fast', 'reasoning']);
  });
});

describe('Cloudflare thinking switch', () => {
  const req = {
    profile: 'fast' as const,
    messages: [{ role: 'user' as const, content: 'x' }],
    maxOutputTokens: 10,
  };
  const body = (thinking?: 'default' | 'off') =>
    new OpenAiCompatibleProvider(
      cloudflareConfig({ accountId: 'a', apiToken: 't', model: 'm', thinking }),
    ).body(req, false);

  it('sends nothing by default and enable_thinking=false when off', () => {
    expect(body()).not.toHaveProperty('chat_template_kwargs');
    expect(body('off')).toHaveProperty('chat_template_kwargs', { enable_thinking: false });
  });
});

describe('rate-limit evidence', () => {
  const hdr = (o: Record<string, string>) => ({ get: (k: string) => o[k.toLowerCase()] ?? null });
  it('parses Groq reset durations and limit headers', async () => {
    const { parseRateLimit, parseResetDuration } = await import('./groq.js');
    expect(parseResetDuration('2m59.56s')).toBe(179_560);
    expect(parseResetDuration('7.66s')).toBe(7660);
    expect(parseResetDuration('120ms')).toBe(120);
    expect(parseResetDuration('nonsense')).toBeUndefined();
    expect(
      parseRateLimit(
        hdr({
          'x-ratelimit-remaining-tokens': '412',
          'x-ratelimit-limit-tokens': '8000',
          'x-ratelimit-reset-tokens': '7.66s',
        }),
      ),
    ).toEqual({
      limitRequests: undefined,
      remainingRequests: undefined,
      limitTokens: 8000,
      remainingTokens: 412,
      resetRequestsMs: undefined,
      resetTokensMs: 7660,
    });
    expect(parseRateLimit(hdr({}))).toBeUndefined();
  });
  it('returns headers and sends reasoning effort when the client supports withResponse', async () => {
    const reply = {
      choices: [{ finish_reason: 'stop', message: { content: 'hi', tool_calls: [] } }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    };
    const create = vi.fn((_b: unknown) => {
      const p = Promise.resolve(reply) as Promise<unknown> & {
        withResponse: () => Promise<unknown>;
      };
      p.withResponse = async () => ({
        data: reply,
        response: { headers: hdr({ 'x-ratelimit-remaining-tokens': '77' }) },
      });
      return p;
    });
    const prov = new GroqProvider({
      apiKey: 'k',
      models,
      pricing,
      client: {
        chat: { completions: { create } },
        models: { list: async () => ({ data: [] }) },
      } as never,
    });
    const r = await prov.chat({
      profile: 'fast',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 10,
      reasoningEffort: 'high',
    });
    expect(r.rateLimit?.remainingTokens).toBe(77);
    expect((create.mock.calls[0]![0] as { reasoning_effort: string }).reasoning_effort).toBe(
      'high',
    );
  });
  it('does not retry a rate limit that asks for a longer wait than it would ever sleep', async () => {
    const chat = vi.fn(async () => {
      throw new LlmError('rl', 'rate_limit', { retryAfterMs: 600_000 });
    });
    const p = new RetryingProvider(
      { name: 'x', chat },
      { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 20_000 },
    );
    await expect(
      p.chat({ profile: 'fast', messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 10 }),
    ).rejects.toMatchObject({ kind: 'rate_limit' });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('a retried call reports its attempts and the time spent waiting', async () => {
    const calls = [
      new LlmError('rl', 'rate_limit', { retryAfterMs: 5000 }),
      new LlmError('rl', 'rate_limit', { retryAfterMs: 5000 }),
    ];
    const inner = {
      name: 'x',
      chat: vi.fn(async () => {
        const e = calls.shift();
        if (e) throw e;
        return {
          content: 'ok',
          toolCalls: [],
          finishReason: 'stop' as const,
          usage: { inputTokens: 1, outputTokens: 1 },
          model: 'm',
          latencyMs: 1,
          estimatedCostUsd: 0,
        };
      }),
    };
    const seen: number[] = [];
    const r = await new RetryingProvider(inner, {
      maxAttempts: 4,
      baseDelayMs: 1,
      maxDelayMs: 20_000,
      sleep: async () => {},
      random: () => 1,
      onRetry: (i) => seen.push(i.waitMs),
    }).chat({ profile: 'fast', messages: [], maxOutputTokens: 1 });
    expect(r.attempts).toBe(3);
    expect(r.waitedMs).toBe(10_000);
    expect(seen).toEqual([5000, 5000]);
  });
});
