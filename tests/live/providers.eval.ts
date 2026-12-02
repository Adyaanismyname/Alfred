import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  cloudflareConfig,
  entrimConfig,
  LlmError,
  OpenAiCompatibleProvider,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolDef,
} from '@alfred/llm-provider';
import { GroqProvider } from '@alfred/llm-provider/groq';

/**
 * Real calls to each configured provider with synthetic data only: what the live endpoints really accept, whether a
 * conversation can move between them, and what it costs. It spends real quota (about a dozen calls per provider).
 *   EVAL_GROQ_MODEL + GROQ_API_KEY
 *   CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN + CLOUDFLARE_MODEL_CHAT
 *   CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS / ..._OUTPUT_TOKENS (optional: neuron estimate)
 *   ENTRIM_API_KEY + ENTRIM_MODEL (optional: ENTRIM_BASE_URL)
 *   EVAL_REPS (default 1), EVAL_OUT (report file)
 *   pnpm eval:providers
 */
const env = process.env;
const zero = { inputPerMTokUsd: 0, outputPerMTokUsd: 0 };

function providers(): Record<string, LlmProvider> {
  const out: Record<string, LlmProvider> = {};
  if (env.GROQ_API_KEY && env.EVAL_GROQ_MODEL) {
    const m = env.EVAL_GROQ_MODEL;
    out.groq = new GroqProvider({
      apiKey: env.GROQ_API_KEY,
      models: { fast: m, reasoning: m },
      pricing: { fast: zero, reasoning: zero },
    });
  }
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: apiToken } = env;
  const model = env.CLOUDFLARE_MODEL_CHAT;
  if (accountId && apiToken && model) {
    const base = cloudflareConfig({ accountId, apiToken, model });
    out.cloudflare = new OpenAiCompatibleProvider(base);
    // CLOUDFLARE_THINKING=off, as information: compare its output and reasoning tokens with the row above
    out['cloudflare-nothink'] = new OpenAiCompatibleProvider(
      cloudflareConfig({ accountId, apiToken, model, thinking: 'off' }),
    );
    // the same endpoint, sending the parameters we leave out in production, to learn whether it takes them
    out['cloudflare-probe'] = new OpenAiCompatibleProvider({
      ...base,
      supports: {
        toolChoice: true,
        parallelToolCalls: true,
        reasoningEffort: true,
        responseFormat: true,
        streamUsage: true,
      },
    });
  }
  if (env.ENTRIM_API_KEY && env.ENTRIM_MODEL) {
    const base = entrimConfig({
      baseUrl: env.ENTRIM_BASE_URL || 'https://api.entrim.ai/v1',
      apiKey: env.ENTRIM_API_KEY,
      model: env.ENTRIM_MODEL,
      pricing: zero,
    });
    out.entrim = new OpenAiCompatibleProvider(base);
    // the one parameter we leave out in production
    out['entrim-probe'] = new OpenAiCompatibleProvider({
      ...base,
      supports: { ...base.supports, parallelToolCalls: true },
    });
  }
  return out;
}

const tool = (name: string, description: string, props: Record<string, unknown>): LlmToolDef => ({
  name,
  description,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(props),
    properties: props,
  },
});
const TOOLS = [
  tool('orders_find', 'Find an order by the customer name. Returns its order id.', {
    customer: { type: 'string' },
  }),
  tool('orders_total', 'The total of one order, by order id.', { orderId: { type: 'string' } }),
  tool('weather_today', 'Today’s weather for a city.', { city: { type: 'string' } }),
];
const base = (messages: LlmMessage[], extra: Partial<LlmRequest> = {}): LlmRequest => ({
  profile: 'reasoning',
  messages,
  maxOutputTokens: 800,
  temperature: 0,
  ...extra,
});
const ask: LlmMessage[] = [
  { role: 'system', content: 'Use the tools to find facts. Never invent them.' },
  { role: 'user', content: 'What is the total of the order for Dana Test?' },
];
const results: Record<string, string> = {
  orders_find: '{"orderId":"ORD-7731"}',
  orders_total: '{"total":"4182.50","currency":"PKR"}',
  weather_today: '{"sky":"clear"}',
};

/** Runs the two-step lookup, taking turn `i` from `turn(i)`, so a conversation can change provider midway. */
async function lookup(turn: (i: number) => LlmProvider, log: LlmResponse[]) {
  const messages = [...ask];
  const used: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await turn(i).chat(base(messages, { tools: TOOLS }));
    log.push(r);
    messages.push({
      role: 'assistant',
      content: r.content,
      ...(r.toolCalls.length ? { toolCalls: r.toolCalls } : {}),
    });
    if (!r.toolCalls.length) {
      expect(used).toEqual(['orders_find', 'orders_total']);
      expect(r.content?.replaceAll(',', '')).toContain('4182.5');
      return;
    }
    for (const c of r.toolCalls) {
      const args = JSON.parse(c.arguments) as Record<string, string>;
      expect(c.id).toBeTruthy();
      if (c.name === 'orders_total') expect(args.orderId).toBe('ORD-7731');
      used.push(c.name);
      messages.push({ role: 'tool', toolCallId: c.id, content: results[c.name] ?? '{}' });
    }
  }
  throw new Error('no answer after 5 turns');
}

describe.skipIf(!env.EVAL_PROVIDERS)('live provider compatibility', () => {
  it('compares tool calling, parameters, hand-over, tokens and latency', async () => {
    const all = providers();
    if (!Object.keys(all).length) throw new Error('no provider configured: see the file comment');
    const rows: string[] = [];
    const run = async (who: string, name: string, f: (log: LlmResponse[]) => Promise<void>) => {
      for (let rep = 0; rep < Number(env.EVAL_REPS ?? 1); rep++) {
        const log: LlmResponse[] = [];
        let verdict = 'pass';
        try {
          await f(log);
        } catch (e) {
          verdict = `FAIL ${e instanceof LlmError ? `${e.kind}: ` : ''}${String(
            (e as Error).message,
          )
            .split('\n')[0]!
            .slice(0, 120)}`;
        }
        const sum = (g: (r: LlmResponse) => number) => log.reduce((n, r) => n + g(r), 0);
        const [i, o] = [sum((r) => r.usage.inputTokens), sum((r) => r.usage.outputTokens)];
        const neurons =
          who.startsWith('cloudflare') && env.CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS
            ? Math.ceil(
                (i * Number(env.CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS) +
                  o * Number(env.CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS)) /
                  1e6,
              )
            : '';
        rows.push(
          `| ${who} | ${name} | ${verdict.replaceAll('|', '/')} | ${log.length} | ${i} | ${o} | ${sum((r) => r.usage.reasoningTokens ?? 0)} | ${sum((r) => r.latencyMs)} | ${neurons} |`,
        );
      }
    };

    for (const [who, p] of Object.entries(all)) {
      if (who.endsWith('-probe')) {
        await run(who, 'extra parameters accepted', async (log) => {
          log.push(
            await p.chat(
              base(ask, { tools: TOOLS, reasoningEffort: 'low', parallelToolCalls: true }),
            ),
          );
        });
        await run(who, 'streaming with usage', async (log) => {
          const r = await p.chat(base([{ role: 'user', content: 'Say hello.' }]), {
            onTextDelta: () => undefined,
          });
          log.push(r);
          expect(r.usage.inputTokens).toBeGreaterThan(0);
        });
        continue;
      }
      await run(who, 'multi-turn tool calls', (log) => lookup(() => p, log));
      await run(who, 'structured reply (response_format)', async (log) => {
        const r = await p.chat(
          base([{ role: 'user', content: 'What is 17 * 23? Reply as JSON.' }], {
            jsonSchema: {
              name: 'answer',
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['value'],
                properties: { value: { type: 'integer' } },
              },
            },
          }),
        );
        log.push(r);
        expect(JSON.parse(r.content ?? '')).toEqual({ value: 391 });
      });
      await run(who, 'output limit honoured', async (log) => {
        const r = await p.chat(
          base([{ role: 'user', content: 'Count from 1 to 500, in words.' }], {
            maxOutputTokens: 400,
          }),
        );
        log.push(r);
        expect(r.finishReason).toBe('length');
        expect(r.usage.outputTokens).toBeGreaterThan(256);
        expect(r.usage.outputTokens).toBeLessThanOrEqual(400);
      });
      await run(who, 'reasoning', async (log) => {
        const r = await p.chat(
          base([
            {
              role: 'user',
              content:
                'A task is due 3 days after the second Monday of March 2027. What date is that? Answer as YYYY-MM-DD only.',
            },
          ]),
        );
        log.push(r);
        expect(r.content).toContain('2027-03-11');
      });
      await run(who, 'streaming', async (log) => {
        let text = '';
        const r = await p.chat(base([{ role: 'user', content: 'Say hello.' }]), {
          onTextDelta: (d) => (text += d),
        });
        log.push(r);
        expect(text.length).toBeGreaterThan(0);
      });
    }
    const a = all.groq;
    for (const other of ['cloudflare', 'entrim']) {
      const b = all[other];
      if (!a || !b) continue;
      await run(`groq → ${other}`, 'hand-over mid-run', (log) =>
        lookup((i) => (i === 0 ? a : b), log),
      );
      await run(`${other} → groq`, 'hand-over mid-run', (log) =>
        lookup((i) => (i === 0 ? b : a), log),
      );
    }

    const report = [
      '| provider | task | result | calls | input | output | reasoning | latency ms | neurons |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...rows,
    ].join('\n');
    console.log(`\n${report}\n`);
    if (env.EVAL_OUT) writeFileSync(env.EVAL_OUT, `${report}\n`);
    // the probes are information; a failing production configuration fails the run
    expect(rows.filter((r) => r.includes('FAIL') && !/-probe|-nothink/.test(r))).toEqual([]);
  });
});
