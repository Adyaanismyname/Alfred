import { describe, expect, it } from 'vitest';
import { AgentLimits, type ToolOutcome } from '@alfred/contracts';
import type { LlmMessage } from '@alfred/llm-provider';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { DefaultPermissionEngine, issueGrant, ToolPolicyRegistry } from '@alfred/permissions';
import { runAgent, type RunJournal, type ToolCallRequest, type ToolGateway } from './index.js';

const registry = new ToolPolicyRegistry();
const SECRET = 's'.repeat(32);
const schema = { type: 'object', properties: {} };
const args = { recipient: 'a', text: 'b' };
const grant = () =>
  issueGrant(SECRET, { tool: 'demo_send_note', account: 'default', args, ttlMs: 60_000 });

function harness(steps: ScriptStep[], journalState: 'started' | 'already_started' = 'started') {
  const order: string[] = [];
  const calls: ToolCallRequest[] = [];
  const persisted: LlmMessage[] = [];
  const completed: Array<{ id: string; outcome: ToolOutcome }> = [];
  const gateway: ToolGateway = {
    listTools: async () =>
      ['system_get_time', 'demo_send_note'].map((name) => ({ name, inputSchema: schema })),
    callTool: async (r) => {
      order.push('call:' + r.name);
      calls.push(r);
      return { isError: false, data: {} };
    },
  };
  const journal: RunJournal = {
    beginToolCall: async (c) => {
      order.push('begin:' + c.tool + ':' + (c.sideEffect ? 'side' : 'read'));
      return journalState;
    },
    completeToolCall: async (c) => {
      completed.push({ id: c.toolCallId, outcome: c.outcome });
      order.push('complete');
    },
  };
  const run = (extra: Partial<Parameters<typeof runAgent>[0]> = {}) =>
    runAgent(
      {
        runId: 'run-1',
        correlationId: 'c',
        principal: { userId: 'owner', origin: 'dashboard', permissions: [] },
        profile: 'fast',
        userMessage: 'go',
        ...extra,
      },
      {
        llm: new ScriptedProvider(steps),
        tools: gateway,
        registry,
        permissions: new DefaultPermissionEngine(registry, SECRET),
        limits: AgentLimits.parse({}),
        journal,
        onMessage: (m) => void persisted.push(m),
        sleep: async () => {},
      },
    );
  return { run, order, calls, persisted, completed };
}

describe('run journal and message persistence', () => {
  it('journals intent BEFORE executing, completion after, and passes an idempotency key', async () => {
    const h = harness([
      { toolCalls: [{ id: 'n1', name: 'demo_send_note', arguments: args }] },
      { text: 'sent' },
    ]);
    await h.run({ grants: [grant()] });
    expect(h.order).toEqual(['begin:demo_send_note:side', 'call:demo_send_note', 'complete']);
    expect(h.calls[0]!.idempotencyKey).toBe('run-1:n1');
    expect(h.completed).toEqual([{ id: 'n1', outcome: 'ok' }]);
  });

  it('persists every appended message in order (system, user, assistant, tool, assistant)', async () => {
    const h = harness([
      { toolCalls: [{ id: 't1', name: 'system_get_time', arguments: {} }] },
      { text: 'done' },
    ]);
    await h.run();
    expect(h.persisted.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  it('crash recovery: a side effect the journal says already started is NOT executed again', async () => {
    const h = harness([{ text: 'unused' }], 'already_started');
    const prior: LlmMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'n1', name: 'demo_send_note', arguments: JSON.stringify(args) }],
      },
    ];
    const out = await h.run({ userMessage: undefined, priorMessages: prior, grants: [grant()] });
    expect(out).toMatchObject({ status: 'reconciliation_required', toolCallIds: ['n1'] });
    expect(h.calls).toHaveLength(0);
  });

  it('crash recovery: an already-started READ call is safely executed again', async () => {
    const h = harness([{ text: 'recovered' }], 'already_started');
    const prior: LlmMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'r1', name: 'system_get_time', arguments: '{}' }],
      },
    ];
    const out = await h.run({ userMessage: undefined, priorMessages: prior });
    expect(out).toMatchObject({ status: 'completed', text: 'recovered' });
    expect(h.calls.map((c) => c.name)).toEqual(['system_get_time']);
  });
});
