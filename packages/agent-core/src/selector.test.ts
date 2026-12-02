import { describe, expect, it } from 'vitest';
import type { LlmToolDef } from '@alfred/llm-provider';
import { toolTokens } from './catalog.js';
import { pickTools, searchTools, selectionContext, toolAreas } from './selector.js';

const def = (name: string, description: string, size = 0): LlmToolDef => ({
  name,
  description: description + 'x'.repeat(size),
  parameters: { type: 'object', properties: {} },
});
const defs = new Map(
  [
    def('gmail_search_messages', 'Search the owner mailbox for email.'),
    def('lms_send_document', 'Send a course file from the university LMS to the chat.'),
    def('cli_execute', 'Look things up on GitHub: repositories, commits and CI workflow runs.'),
    def('memory_search', 'Search what is remembered.', 4000),
  ].map((d) => [d.name, d]),
);

describe('picking tools from scores', () => {
  const policy = { threshold: 0.5, budgetTokens: 10_000, maxTools: 8 };
  it('takes what passes the threshold, best first, and nothing otherwise', () => {
    const scores = { gmail_search_messages: 0.6, lms_send_document: 0.9, cli_execute: 0.49 };
    expect(pickTools(scores, defs, policy)).toEqual(['lms_send_document', 'gmail_search_messages']);
    expect(pickTools({ cli_execute: 0.1 }, defs, policy)).toEqual([]);
    expect(pickTools({ not_a_tool: 1 }, defs, policy)).toEqual([]);
  });
  it('skips a definition that does not fit and keeps filling with smaller ones', () => {
    const budgetTokens =
      toolTokens(defs.get('lms_send_document')!) + toolTokens(defs.get('cli_execute')!);
    const scores = { lms_send_document: 0.9, memory_search: 0.8, cli_execute: 0.7 };
    expect(pickTools(scores, defs, { ...policy, budgetTokens })).toEqual([
      'lms_send_document',
      'cli_execute',
    ]);
    expect(pickTools(scores, defs, { ...policy, maxTools: 1 })).toEqual(['lms_send_document']);
  });
});

describe('finding tools by description', () => {
  it('ranks by the words of the query and returns nothing when none match', () => {
    expect(searchTools('find failed GitHub workflow runs', defs.values())[0]).toBe('cli_execute');
    expect(searchTools('read my emails', defs.values())[0]).toBe('gmail_search_messages');
    expect(searchTools('quantum teleportation', defs.values())).toEqual([]);
  });
  it('names the areas from the tool names, so a new integration appears by itself', () => {
    expect(toolAreas(['gmail_a', 'gmail_b', 'newthing_do'])).toEqual(['gmail', 'newthing']);
  });
});

describe('what a selector is told', () => {
  it('sends the whole latest burst, a few clipped earlier turns, and no tool results', () => {
    const c = selectionContext(
      [
        { role: 'system', content: 'SYSTEM' },
        ...Array.from({ length: 6 }, (_, i) => ({ role: 'assistant', content: `old ${i}` })),
        { role: 'tool', content: 'PRIVATE RESULT' },
        { role: 'assistant', content: 'long '.repeat(200) },
        { role: 'user', content: 'send it' },
        { role: 'user', content: 'the pdf one' },
      ],
      ['lms_search_materials'],
    )!;
    expect(c.message).toBe('send it the pdf one');
    expect(c.recent).toHaveLength(4);
    expect(c.recent.at(-1)!.text).toHaveLength(200);
    expect(c.recentTools).toEqual(['lms_search_materials']);
    expect(JSON.stringify(c)).not.toMatch(/SYSTEM|PRIVATE RESULT/);
  });
  it('cuts secret-shaped text and long input', () => {
    const key = `github_pat_${'A1'.repeat(20)}`;
    const c = selectionContext([
      { role: 'user', content: `use ${key} and Bearer abcdefgh12345 ${'word '.repeat(400)}` },
    ])!;
    expect(c.message).not.toContain(key);
    expect(c.message).not.toContain('abcdefgh12345');
    expect(c.message).toContain('[secret]');
    expect(c.message.length).toBeLessThanOrEqual(800);
  });
  it('has nothing to say when there is no new message', () => {
    expect(selectionContext([{ role: 'assistant', content: 'hi' }])).toBeUndefined();
  });
});
