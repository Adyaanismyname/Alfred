import { describe, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { DefaultPermissionEngine, ToolPolicyRegistry } from '@alfred/permissions';
import { runAgent, type ToolCallRequest, type ToolGateway } from './index.js';

const registry = new ToolPolicyRegistry();
const SECRET = 's'.repeat(32);
const schema = { type: 'object', properties: {} };

function harness(steps: ScriptStep[], limits: Partial<AgentLimits> = {}) {
  const calls: ToolCallRequest[] = [];
  const gateway: ToolGateway = {
    listTools: async () =>
      ['system_get_time', 'demo_send_note', 'responsibility_add'].map((name) => ({
        name,
        inputSchema: schema,
      })),
    callTool: async (r) => {
      calls.push(r);
      return { isError: false, data: {} };
    },
  };
  const llm = new ScriptedProvider(steps);
  const run = (extra: Partial<Parameters<typeof runAgent>[0]> = {}) =>
    runAgent(
      {
        runId: 'r',
        correlationId: 'c',
        principal: { origin: 'api', permissions: [] },
        profile: 'fast',
        userMessage: 'go',
        ...extra,
      },
      {
        llm,
        tools: gateway,
        registry,
        permissions: new DefaultPermissionEngine(registry, SECRET),
        limits: AgentLimits.parse(limits),
        sleep: async () => {},
      },
    );
  return { run, calls, llm };
}

const note = {
  toolCalls: [{ id: 'n1', name: 'demo_send_note', arguments: { recipient: 'a', text: 'b' } }],
};

describe('rejection and resume', () => {
  it('a rejected approval resolves the call without executing and lets the model continue', async () => {
    const { run, calls, llm } = harness([note, { text: 'ok, I will not send it' }]);
    const first = await run();
    expect(first.status).toBe('waiting_approval');

    const second = await run({
      userMessage: undefined,
      priorMessages: first.messages,
      rejectedToolCallIds: ['n1'],
      carriedStats: first.stats,
    });
    expect(second).toMatchObject({ status: 'completed', text: 'ok, I will not send it' });
    expect(calls).toHaveLength(0);
    const toolResult = JSON.parse(
      (llm.requests[1]!.messages.at(-1) as { content: string }).content,
    );
    expect(toolResult.result.error).toMatch(/rejected/);
  });

  it('a resumed run refuses to repeat a change it already made, whichever model asks', async () => {
    const add = (id: string) => ({
      toolCalls: [{ id, name: 'responsibility_add', arguments: '{"title":"x"}' }],
    });
    const { run, calls, llm } = harness([add('a1'), note, add('a2'), { text: 'done' }]);
    const first = await run();
    expect(first.status).toBe('waiting_approval');

    const second = await run({
      userMessage: undefined,
      priorMessages: first.messages,
      rejectedToolCallIds: ['n1'],
      carriedStats: first.stats,
    });
    expect(second.status).toBe('completed');
    expect(calls.map((c) => c.name)).toEqual(['responsibility_add']);
    expect((llm.requests.at(-1)!.messages.at(-1) as { content: string }).content).toContain(
      'identical call already made',
    );
  });

  it('limits span resumes: carried counters cannot be reset by pausing for approval', async () => {
    const { run } = harness([{ text: 'never reached' }], { maxIterations: 2 });
    const out = await run({
      carriedStats: {
        iterations: 2,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
      },
    });
    expect(out).toMatchObject({ status: 'limit_reached', limit: 'maxIterations' });

    const spent = await harness([{ text: 'never' }], { maxCostUsd: 0.5 }).run({
      carriedStats: {
        iterations: 1,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0.5,
      },
    });
    expect(spent).toMatchObject({ status: 'limit_reached', limit: 'maxCostUsd' });
  });
});
