import { describe, expect, it } from 'vitest';
import { InMemoryRateStore, InMemoryUsageStore } from '@alfred/llm-provider';
import type { GroqLike } from '@alfred/llm-provider/groq';
import { createLogger } from '@alfred/observability';
import { buildLlm, type LlmDeps, type LlmEnv } from './llm.js';

const env = (over: Partial<LlmEnv> = {}): LlmEnv => ({
  GROQ_API_KEY: 'k',
  GROQ_MODEL_FAST: 'g',
  GROQ_MODEL_REASONING: 'g',
  GROQ_PRICE_FAST_INPUT_PER_MTOK: 0,
  GROQ_PRICE_FAST_OUTPUT_PER_MTOK: 0,
  GROQ_PRICE_REASONING_INPUT_PER_MTOK: 0,
  GROQ_PRICE_REASONING_OUTPUT_PER_MTOK: 0,
  GROQ_REQUEST_TIMEOUT_MS: 1000,
  LLM_BACKGROUND_RESERVE: 0.3,
  LLM_PROVIDER_PRIMARY: 'groq',
  LLM_PROVIDER_FALLBACKS: 'cloudflare',
  LLM_FREE_ONLY: true,
  LLM_ROUTING_MAX_WAIT_MS: 20_000,
  LLM_ROUTING_MID_TASK_MAX_WAIT_MS: 40_000,
  LLM_ROUTING_BACKGROUND_MAX_WAIT_MS: 60_000,
  LLM_ROUTING_PREFER_PRIMARY_MS: 2000,
  LLM_ROUTING_EXPECTED_OUTPUT_TOKENS: 400,
  GROQ_LIMIT_RPM: 30,
  GROQ_LIMIT_RPD: 1000,
  GROQ_LIMIT_TPM: 8000,
  GROQ_LIMIT_TPD: 200_000,
  GROQ_EXPECTED_LATENCY_MS: 1000,
  CLOUDFLARE_EXPECTED_LATENCY_MS: 4000,
  CLOUDFLARE_ENABLED: true,
  CLOUDFLARE_THINKING: 'default',
  CLOUDFLARE_ALLOW_PRIVATE_DATA: true,
  CLOUDFLARE_ACCOUNT_ID: 'abc',
  CLOUDFLARE_API_TOKEN: 't',
  CLOUDFLARE_MODEL_CHAT: 'cf-model',
  CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS: 1,
  CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS: 1,
  CLOUDFLARE_DAILY_NEURON_BUDGET: 9000,
  CLOUDFLARE_LARGE_MODEL_SHARE: 0.5,
  CLOUDFLARE_REQUEST_TIMEOUT_MS: 1000,
  ENTRIM_ENABLED: false,
  ENTRIM_ALLOW_PRIVATE_DATA: false,
  ENTRIM_BASE_URL: 'https://entrim.test/v1',
  ENTRIM_REQUEST_TIMEOUT_MS: 1000,
  ENTRIM_EXPECTED_LATENCY_MS: 3000,
  ...over,
});
const groq = (list: () => Promise<{ data: Array<{ id: string }> }>): GroqLike => ({
  chat: { completions: { create: async () => ({}) } },
  models: { list },
});
const deps = (client = groq(async () => ({ data: [{ id: 'g' }, { id: 's' }] }))): LlmDeps => ({
  rateStore: () => new InMemoryRateStore(),
  usage: new InMemoryUsageStore(),
  log: createLogger({ service: 'test', level: 'silent' }),
  groqClient: client,
});
const names = async (e: LlmEnv, d = deps()) =>
  (await buildLlm(e, d)).routes.map((r) => `${r.provider}:${r.model('chat')}`);

describe('provider configuration', () => {
  const four = {
    GROQ_MODEL_FALLBACK: 's',
    GROQ_PRICE_FALLBACK_INPUT_PER_MTOK: 0,
    GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK: 0,
    CLOUDFLARE_MODEL_SMALL: 'cf-small',
    CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS: 1,
    CLOUDFLARE_SMALL_NEURONS_PER_M_OUTPUT_TOKENS: 1,
  };

  it('uses both Groq models before Cloudflare, and the main Cloudflare model before the small one', async () => {
    expect(await names(env(four))).toEqual([
      'groq:g',
      'groq:s',
      'cloudflare:cf-model',
      'cloudflare:cf-small',
    ]);
  });

  it('both Cloudflare models draw on one allowance; the main one only on its share of it', async () => {
    const d = deps();
    const { routes } = await buildLlm(env(four), d);
    const [large, small] = routes.filter((r) => r.provider === 'cloudflare');
    const ask = { profile: 'chat' as const, messages: [], maxOutputTokens: 1 };
    const spend = (neurons: number) =>
      d.usage.add('cloudflare', new Date().toISOString().slice(0, 10), { neurons });
    await spend(4500); // half of 9000
    expect(await large!.hasRoom!(ask, 'interactive')).toBe(false);
    expect(await small!.hasRoom!(ask, 'interactive')).toBe(true);
    await spend(4500);
    expect(await small!.hasRoom!(ask, 'interactive')).toBe(false);
  });

  const backup = { CLOUDFLARE_BACKUP_ACCOUNT_ID: 'def', CLOUDFLARE_BACKUP_API_TOKEN: 'u' };

  it('puts the backup account after the first, each with its own allowance', async () => {
    const d = deps();
    const both = env({ ...four, ...backup });
    expect(await names(both, d)).toEqual([
      'groq:g',
      'groq:s',
      'cloudflare:cf-model',
      'cloudflare:cf-small',
      'cloudflare-backup:cf-model',
      'cloudflare-backup:cf-small',
    ]);
    const { routes } = await buildLlm(both, d);
    await d.usage.add('cloudflare', new Date().toISOString().slice(0, 10), { neurons: 9000 });
    const ask = { profile: 'chat' as const, messages: [], maxOutputTokens: 1 };
    const room = await Promise.all(routes.slice(2).map((r) => r.hasRoom!(ask, 'interactive')));
    expect(room).toEqual([false, false, true, true]);
  });

  it('answers from the backup account when the first one refuses, and then leaves the first alone', async () => {
    const sent: string[] = [];
    const { llm } = await buildLlm(
      env({ ...backup, LLM_PROVIDER_PRIMARY: 'cloudflare', LLM_PROVIDER_FALLBACKS: '' }),
      {
        ...deps(),
        fetch: async (url, init) => {
          const account = /accounts\/(\w+)\//.exec(String(url))![1]!;
          const auth = new Headers(init?.headers).get('authorization');
          sent.push(`${account} ${auth}`);
          return account === 'abc'
            ? Response.json({ errors: [{ code: 4006, message: 'used up' }] }, { status: 429 })
            : Response.json({
                choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
                usage: { prompt_tokens: 10, completion_tokens: 2 },
              });
        },
      },
    );
    const ask = {
      profile: 'chat' as const,
      messages: [{ role: 'user' as const, content: 'hi' }],
      maxOutputTokens: 10,
    };
    await expect(llm.chat(ask)).resolves.toMatchObject({ provider: 'cloudflare-backup' });
    await expect(llm.chat(ask)).resolves.toMatchObject({ provider: 'cloudflare-backup' });
    // each account is sent its own token
    expect(sent).toEqual(['abc Bearer t', 'def Bearer u', 'def Bearer u']);
  });

  it('refuses half a backup account, or the first account again', async () => {
    await expect(names(env({ CLOUDFLARE_BACKUP_ACCOUNT_ID: 'def' }))).rejects.toThrow(
      'CLOUDFLARE_BACKUP_API_TOKEN',
    );
    await expect(names(env({ CLOUDFLARE_BACKUP_API_TOKEN: 'u' }))).rejects.toThrow(
      'CLOUDFLARE_BACKUP_ACCOUNT_ID',
    );
    await expect(names(env({ ...backup, CLOUDFLARE_BACKUP_ACCOUNT_ID: 'ABC' }))).rejects.toThrow(
      'different account',
    );
  });

  it('refuses a second Cloudflare model without its neuron rates', async () => {
    await expect(names(env({ CLOUDFLARE_MODEL_SMALL: 'cf-small' }))).rejects.toThrow(
      'CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS',
    );
  });

  it('a leftover tools provider no longer goes first, stays a fallback, and still needs consent', async () => {
    const tools = { LLM_PROVIDER_FALLBACKS: '', LLM_PROVIDER_TOOLS: 'cloudflare' };
    expect(await names(env(tools))).toEqual(['groq:g', 'cloudflare:cf-model']);
    expect(await names(env({ ...tools, CLOUDFLARE_ALLOW_PRIVATE_DATA: false }))).toEqual([
      'groq:g',
    ]);
  });

  it('never sends anything to Cloudflare without being enabled AND given consent', async () => {
    expect(await names(env({ CLOUDFLARE_ALLOW_PRIVATE_DATA: false }))).toEqual(['groq:g']);
    expect(await names(env({ CLOUDFLARE_ENABLED: false }))).toEqual(['groq:g']);
    expect(await names(env({ LLM_PROVIDER_FALLBACKS: '' }))).toEqual(['groq:g']);
    await expect(
      names(
        env({
          LLM_PROVIDER_PRIMARY: 'cloudflare',
          LLM_PROVIDER_FALLBACKS: '',
          CLOUDFLARE_ALLOW_PRIVATE_DATA: false,
        }),
      ),
    ).rejects.toThrow('no usable inference provider');
  });

  it('refuses a paid-size budget in free-only mode, missing settings and unknown providers', async () => {
    await expect(names(env({ CLOUDFLARE_DAILY_NEURON_BUDGET: 10_001 }))).rejects.toThrow('free');
    await expect(names(env({ CLOUDFLARE_API_TOKEN: undefined }))).rejects.toThrow(
      'CLOUDFLARE_API_TOKEN',
    );
    await expect(names(env({ LLM_PROVIDER_FALLBACKS: 'openrouter' }))).rejects.toThrow(
      'unknown inference provider',
    );
  });

  it('starts during a Groq outage only when something else can serve', async () => {
    const down = () => deps(groq(async () => Promise.reject(new Error('down'))));
    expect(await names(env(), down())).toHaveLength(2);
    await expect(names(env({ CLOUDFLARE_ENABLED: false }), down())).rejects.toThrow();
  });
});

describe('Entrim (paid)', () => {
  const on: Partial<LlmEnv> = {
    LLM_PROVIDER_PRIMARY: 'entrim',
    LLM_PROVIDER_FALLBACKS: 'groq,cloudflare',
    LLM_FREE_ONLY: false,
    ENTRIM_ENABLED: true,
    ENTRIM_ALLOW_PRIVATE_DATA: true,
    ENTRIM_API_KEY: 'ek',
    ENTRIM_MODEL: 'e-model',
    ENTRIM_PRICE_INPUT_PER_MTOK: 1,
    ENTRIM_PRICE_OUTPUT_PER_MTOK: 10,
  };
  const ask = {
    profile: 'chat' as const,
    messages: [{ role: 'user' as const, content: 'hi' }],
    maxOutputTokens: 10,
  };
  const ok = () =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
    });

  it('is used only when enabled, consented to and paying is allowed', async () => {
    expect((await names(env(on)))[0]).toBe('entrim:e-model');
    for (const off of [{ ENTRIM_ENABLED: false }, { ENTRIM_ALLOW_PRIVATE_DATA: false }])
      expect(await names(env({ ...on, ...off }))).toEqual(['groq:g', 'cloudflare:cf-model']);
    await expect(names(env({ ...on, LLM_FREE_ONLY: true }))).rejects.toThrow('LLM_FREE_ONLY=false');
    await expect(names(env({ ...on, ENTRIM_API_KEY: undefined }))).rejects.toThrow(
      'ENTRIM_API_KEY',
    );
    await expect(names(env({ ...on, ENTRIM_PRICE_OUTPUT_PER_MTOK: undefined }))).rejects.toThrow(
      'ENTRIM_PRICE_OUTPUT_PER_MTOK',
    );
  });

  it('sends the call to Entrim with its key and model, and estimates the cost', async () => {
    const sent: Array<{ url: string; auth: string | null; model: unknown; max: unknown }> = [];
    const { llm } = await buildLlm(env(on), {
      ...deps(),
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push({
          url: String(url),
          auth: new Headers(init?.headers).get('authorization'),
          model: body.model,
          max: body.max_tokens,
        });
        return ok();
      },
    });
    await expect(llm.chat(ask)).resolves.toMatchObject({
      provider: 'entrim',
      estimatedCostUsd: 0.002,
    });
    expect(sent).toEqual([
      {
        url: 'https://entrim.test/v1/chat/completions',
        auth: 'Bearer ek',
        model: 'e-model',
        max: 10,
      },
    ]);
  });

  it.each([
    [402, 'Payment required'],
    [400, 'Budget has been exceeded'],
    [429, 'Insufficient credits'],
    [401, 'Invalid API key'],
    [400, 'Invalid model name passed in model=e-model. Call `/v1/models` to view your models.'],
  ])('as the first provider, hands over when it answers %i "%s"', async (status, message) => {
    const { llm } = await buildLlm(env({ ...on, LLM_PROVIDER_FALLBACKS: 'cloudflare' }), {
      ...deps(),
      fetch: async (url) =>
        String(url).startsWith('https://entrim.test')
          ? Response.json({ error: { message, code: String(status) } }, { status })
          : ok(),
    });
    await expect(llm.chat(ask)).resolves.toMatchObject({ provider: 'cloudflare' });
  });

  it('passes any other rejected request back, as for any first provider', async () => {
    const { llm } = await buildLlm(env(on), {
      ...deps(),
      fetch: async () =>
        Response.json({ error: { message: 'bad tool schema', code: '400' } }, { status: 400 }),
    });
    await expect(llm.chat(ask)).rejects.toMatchObject({ kind: 'bad_request' });
  });
});
