/**
 * What carrying tool definitions and ids between messages saves mechanically, on the production run path (real
 * handler, MCP tools and database). The "model" is a script that always takes the shortest correct route, so this
 * measures calls and prompt size only. It says nothing about how a real model behaves: for that use
 *   LIVE_VARIANTS=catalog,catalog-cache pnpm eval:live
 *
 *   eval "$(./infrastructure/deployment/test-db.sh)"; pnpm bench tests/bench/tool-cache.bench.ts
 */
import { describe, expect, it } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@alfred/llm-provider';
import { resetDb, testPrisma } from '../helpers/db.js';
import { Stack } from '../live/stack.js';
import { variantByName } from '../live/variants.js';

/** One owner message each, with the tool a competent model would need for it. */
const TURNS = [
  { say: 'remind me to call the bank tomorrow at 9', tool: 'responsibility_add' },
  { say: 'also remind me to send the report tomorrow at 10', tool: 'responsibility_add' },
  { say: 'what is open?', tool: 'responsibility_list' },
  { say: 'the bank one is done', tool: 'responsibility_update' },
  { say: 'remind me to buy milk tomorrow at 11', tool: 'responsibility_add' },
] as const;

function shortestRoute(current: () => (typeof TURNS)[number]) {
  const seen = { calls: 0, promptTokens: 0 };
  let n = 0;
  const llm: LlmProvider = {
    name: 'scripted',
    async chat(req: LlmRequest): Promise<LlmResponse> {
      seen.calls++;
      seen.promptTokens += Math.ceil(JSON.stringify([req.messages, req.tools ?? []]).length / 4);
      const turn = current();
      const offered = (name: string) => req.tools?.some((t) => t.name === name);
      const results = req.messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
      const ran = (name: string) => results.some((r) => r.includes(`"tool":"${name}"`));
      const call = (name: string, args: object): LlmResponse => ({
        content: null,
        toolCalls: [{ id: `c${++n}`, name, arguments: JSON.stringify(args) }],
        finishReason: 'tool_calls',
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'scripted',
        latencyMs: 0,
        estimatedCostUsd: 0,
      });
      const say = (content: string): LlmResponse => ({
        ...call('x', {}),
        content,
        toolCalls: [],
        finishReason: 'stop',
      });
      if (ran(turn.tool)) return say('okay');
      const need = (name: string) =>
        offered(name) ? undefined : call('use_tools', { names: [name] });
      if (turn.tool === 'responsibility_update') {
        // The id of the first reminder: from the references if they are there, otherwise looked up.
        const text = [String(req.messages[0]!.content), ...results].join('\n');
        const refs = [...text.matchAll(/responsibility_add: [^\n]*?\bid=([0-9a-f-]{36})/g)];
        const listed = /\\?"id\\?":\\?"([0-9a-f-]{36})/.exec(results.join('\n'));
        const id = refs.at(-1)?.[1] ?? listed?.[1];
        if (!id) return need('responsibility_list') ?? call('responsibility_list', {});
        return need(turn.tool) ?? call(turn.tool, { id, action: 'complete' });
      }
      const args =
        turn.tool === 'responsibility_add' ? { title: turn.say, due: '2030-01-01T09:00' } : {};
      return need(turn.tool) ?? call(turn.tool, args);
    },
  };
  return { llm, seen };
}

describe('tool cache benchmark (scripted model, mechanics only)', () => {
  it('compares calls and prompt size across a five-message conversation', async () => {
    const prisma = testPrisma();
    const rows: Array<Record<string, number | string>> = [];
    for (const name of ['catalog', 'catalog-cache']) {
      await resetDb(prisma);
      let i = 0;
      const { llm, seen } = shortestRoute(() => TURNS[i]!);
      const stack = await Stack.create({ prisma, llm, variant: variantByName(name) });
      let discovery = 0;
      let lookups = 0;
      let succeeded = 0;
      try {
        for (i = 0; i < TURNS.length; i++) {
          const r = await stack.say(TURNS[i]!.say);
          discovery += r.discoverySteps;
          if (TURNS[i]!.tool === 'responsibility_update')
            lookups += r.toolCalls.filter((c) => c.tool === 'responsibility_list').length;
          if (r.toolCalls.some((c) => c.tool === TURNS[i]!.tool && c.status === 'SUCCEEDED'))
            succeeded++;
        }
      } finally {
        await stack.shutdown();
      }
      rows.push({
        variant: name,
        llmCalls: seen.calls,
        estPromptTokens: seen.promptTokens,
        discoverySteps: discovery,
        repeatLookups: lookups,
        succeeded: `${succeeded}/${TURNS.length}`,
      });
    }
    await prisma.$disconnect();
    console.table(rows);
    const [before, after] = rows as [Record<string, number>, Record<string, number>];
    expect(after.succeeded).toBe(`${TURNS.length}/${TURNS.length}`);
    expect(after.llmCalls).toBeLessThan(before.llmCalls!);
  });
});
