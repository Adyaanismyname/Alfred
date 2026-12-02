import { describe, expect, it } from 'vitest';
import { createLogger } from '@alfred/observability';
import { toolSelectorEnv } from '@alfred/config';
import { SelectorSwitchedOff } from '@alfred/agent-core';
import { createToolSelection, JevSelector } from './jev.js';

const context = {
  message: 'Send me the latest Big Data lecture',
  recent: [{ role: 'assistant' as const, text: 'which course?' }],
  recentTools: ['lms_courses'],
};
const candidates = [
  { name: 'lms_send_document', description: 'Send a course file to the chat.' },
  { name: 'gmail_list_unread', description: 'List unread mail.' },
];
const answer = (over: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({
  model: 'jev-x-free',
  answers: {
    lms_send_document: { type: 'noul', noul: 0.9 },
    gmail_list_unread: { type: 'noul', noul: 0.02 },
  },
  usage: {
    input_tokens: 120,
    output_tokens: 9,
    cost: 0,
    opencode: { billing_source: 'free' },
    ...usage,
  },
  ...over,
});

function jev(reply: () => Response | Promise<Response>) {
  let t = 0;
  const sent: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const selector = new JevSelector({
    url: 'https://example.test/systemone',
    apiKey: 'secret-key',
    model: 'jev-x-free',
    timeoutMs: 1000,
    dailyRequests: 6,
    now: () => t,
    fetch: async (_u, init) => {
      sent.push({
        headers: new Headers(init!.headers),
        body: JSON.parse(String(init!.body)) as Record<string, unknown>,
      });
      return reply();
    },
  });
  return { selector, sent, advance: (ms: number) => void (t += ms) };
}

describe('Jev tool selector', () => {
  it('asks one yes/no question per tool in a single request', async () => {
    const j = jev(() => Response.json(answer()));
    const r = await j.selector.selectTools(context, candidates);
    expect(r.scores).toEqual({ lms_send_document: 0.9, gmail_list_unread: 0.02 });
    expect(r).toMatchObject({ model: 'jev-x-free', inputTokens: 120, outputTokens: 9 });
    expect(j.sent).toHaveLength(1);
    const { body, headers } = j.sent[0]!;
    expect(headers.get('authorization')).toBe('Bearer secret-key');
    expect(Object.keys(body.questions as object)).toEqual([
      'lms_send_document',
      'gmail_list_unread',
    ]);
    expect(body.state).toContain('Big Data lecture');
    expect(body.state).toContain('which course?');
    expect(JSON.stringify(body)).toContain('Send a course file to the chat.');
  });

  it.each([
    ['a missing answer', { answers: { lms_send_document: { type: 'noul', noul: 0.9 } } }],
    [
      'a score out of range',
      {
        answers: {
          lms_send_document: { type: 'noul', noul: 4 },
          gmail_list_unread: { type: 'noul', noul: 0 },
        },
      },
    ],
    ['no answers', { answers: undefined }],
  ])('rejects %s', async (_n, over) => {
    const j = jev(() => Response.json(answer(over)));
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow('valid score');
  });

  it.each([
    ['a cost', {}, { cost: 0.001 }],
    ['another billing source', {}, { opencode: { billing_source: 'balance' } }],
    ['no billing source', {}, { opencode: undefined }],
    ['another model', { model: 'jev-x' }, {}],
  ])('switches itself off for good on %s', async (_n, over, usage) => {
    const j = jev(() => Response.json(answer(over, usage)));
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow(SelectorSwitchedOff);
    j.advance(86_400_000);
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow('stays off');
    expect(j.sent).toHaveLength(1);
  });

  it('never repeats an error body, tries once, and pauses after three failures', async () => {
    const j = jev(() => new Response('echo: Big Data lecture', { status: 429 }));
    for (let i = 0; i < 3; i++)
      await expect(j.selector.selectTools(context, candidates)).rejects.toThrow(
        /^selector HTTP 429$/,
      );
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow('paused');
    expect(j.sent).toHaveLength(3);
    j.advance(60_000);
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow('429');
    j.advance(60_000); // the pause doubled
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow('paused');
  });

  it('stops asking at the daily limit and starts again the next day', async () => {
    const j = jev(() => Response.json(answer()));
    for (let i = 0; i < 6; i++) await j.selector.selectTools(context, candidates);
    await expect(j.selector.selectTools(context, candidates)).rejects.toThrow(
      'daily request limit',
    );
    expect(j.sent).toHaveLength(6);
    j.advance(86_400_000);
    await expect(j.selector.selectTools(context, candidates)).resolves.toMatchObject({
      billingSource: 'free',
      costUsd: 0,
    });
  });

  it('is built only with consent, a key and a free model', () => {
    const log = createLogger({ service: 't', level: 'silent' });
    const make = (over: Record<string, string>, switchedOffBefore = false) =>
      createToolSelection(
        toolSelectorEnv.parse({
          TOOL_SELECTOR: 'on',
          TOOL_SELECTOR_ALLOW_PRIVATE_DATA: 'true',
          OPENCODE_API_KEY: 'k',
          TOOL_SELECTOR_MODEL: 'jev-x-free',
          ...over,
        }),
        log,
        { switchedOffBefore },
      );
    expect(make({})).toMatchObject({ mode: 'on', policy: { threshold: 0.5, maxTools: 8 } });
    expect(make({ TOOL_SELECTOR: 'off' })).toBeUndefined();
    expect(make({ TOOL_SELECTOR_ALLOW_PRIVATE_DATA: 'false' })).toBeUndefined();
    expect(make({ TOOL_SELECTOR_MODEL: 'jev-x' })).toBeUndefined();
    expect(make({}, true)).toBeUndefined();
  });
});
