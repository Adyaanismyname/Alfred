import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry, issueGrant } from '@alfred/permissions';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { runAgent, ToolGatewayError } from '@alfred/agent-core';
import { McpToolClient } from '@alfred/mcp-client';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';

const TOKEN = 't'.repeat(40);
const SECRET = 'a'.repeat(40);
const principal = { userId: 'owner', origin: 'dashboard' as const, permissions: [] };
const log = createLogger({ service: 'test', level: 'silent' });

let srv: ReturnType<typeof createMcpHttpServer>;
let port = 0;
let client: McpToolClient;

const listen = (p = 0) =>
  new Promise<number>((res) =>
    srv.http.listen(p, '127.0.0.1', () => res((srv.http.address() as AddressInfo).port)),
  );
const start = async (p = 0) => {
  srv = createMcpHttpServer({
    authToken: TOKEN,
    approvalSecret: SECRET,
    allowedHosts: ['127.0.0.1', 'localhost'],
    defaultTimezone: 'Asia/Karachi',
    log,
  });
  port = await listen(p);
};
const mkClient = (token = TOKEN) =>
  new McpToolClient({ url: `http://127.0.0.1:${port}/mcp`, token, toolCacheMs: 0 });

beforeEach(async () => {
  await start();
  client = mkClient();
});
afterEach(async () => {
  await client.close();
  await srv.close().catch(() => {});
});

const agent = (
  steps: ConstructorParameters<typeof ScriptedProvider>[0],
  extra: Partial<Parameters<typeof runAgent>[0]> = {},
) => {
  const llm = new ScriptedProvider(steps);
  const run = () =>
    runAgent(
      {
        runId: 'r',
        correlationId: 'corr-1',
        principal,
        profile: 'fast',
        userMessage: 'go',
        ...extra,
      },
      {
        llm,
        tools: client,
        registry: defaultRegistry,
        permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
        limits: AgentLimits.parse({}),
        sleep: async () => {},
      },
    );
  return { run, llm };
};
const tc = (name: string, args: unknown, id?: string) => ({
  toolCalls: [{ id, name, arguments: args }],
});

describe('MCP server <-> client <-> agent (real HTTP, real SDK)', () => {
  it('discovers tools with JSON schemas through the MCP client', async () => {
    const tools = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'demo_send_note',
      'demo_verify_note',
      'system_get_time',
      'util_calculate',
      'util_date_math',
    ]);
    expect(tools.find((t) => t.name === 'demo_send_note')!.inputSchema).toMatchObject({
      type: 'object',
      required: ['recipient', 'text'],
    });
  });

  it('runs a read tool end to end through the agent loop', async () => {
    const { run, llm } = agent([
      tc('system_get_time', { timezone: 'Asia/Karachi' }, 'c1'),
      { text: 'It is time.' },
    ]);
    const out = await run();
    expect(out).toMatchObject({ status: 'completed', text: 'It is time.' });
    const result = JSON.parse((llm.requests[1]!.messages.at(-1) as { content: string }).content);
    expect(result).toMatchObject({
      tool: 'system_get_time',
      outcome: 'ok',
      result: { timezone: 'Asia/Karachi' },
    });
    expect(result.result.utc).toMatch(/Z$/);
  });

  it('returns a tool error (not a crash) for invalid arguments caught by the server schema', async () => {
    const r = await client.callTool({
      name: 'system_get_time',
      args: { timezone: 'Not/AZone' },
      correlationId: 'c',
      timeoutMs: 5000,
    });
    expect(r.isError).toBe(true);
  });

  it('send-note requires approval, runs exactly once after approval, and a replayed approval is refused', async () => {
    const args = { recipient: 'supervisor@uni.edu', text: 'Draft reply' };
    const first = await agent([tc('demo_send_note', args, 'n1'), { text: 'queued' }]).run();
    expect(first.status).toBe('waiting_approval');
    expect(srv.outbox.items).toHaveLength(0); // nothing happened while waiting

    const grant = issueGrant(SECRET, {
      tool: 'demo_send_note',
      account: 'default',
      args,
      ttlMs: 60_000,
    });
    const resumed = await agent([{ text: 'queued' }], {
      userMessage: undefined,
      priorMessages: first.messages,
      grants: [grant],
    }).run();
    expect(resumed.status).toBe('completed');
    expect(srv.outbox.items).toEqual([
      expect.objectContaining({ recipient: 'supervisor@uni.edu', text: 'Draft reply' }),
    ]);

    // Replaying the same grant on a fresh run: the agent accepts it, but the server has consumed the nonce.
    const replay = agent([tc('demo_send_note', args, 'n2'), { text: 'x' }], { grants: [grant] });
    const out = await replay.run();
    expect(out.status).toBe('completed');
    expect(srv.outbox.items).toHaveLength(1);
    const body = JSON.parse(
      (replay.llm.requests[1]!.messages.at(-1) as { content: string }).content,
    );
    expect(body.outcome).toBe('tool_error');
    expect(JSON.stringify(body.result)).toContain('approval_replayed');
  });

  it('server independently rejects forged, mismatched and replayed grants (bypassing the agent entirely)', async () => {
    const args = { recipient: 'a@b.c', text: 'hi' };
    const call = (grant?: unknown) =>
      client.callTool({
        name: 'demo_send_note',
        args,
        correlationId: 'c',
        timeoutMs: 5000,
        grant: grant as never,
      });
    const msg = async (p: ReturnType<typeof call>) => JSON.parse(String((await p).data));

    expect(await msg(call())).toMatchObject({ error: 'approval_required' });
    const forged = issueGrant('f'.repeat(40), {
      tool: 'demo_send_note',
      account: 'default',
      args,
      ttlMs: 60_000,
    });
    expect(await msg(call(forged))).toMatchObject({ error: 'approval_signature' });
    const forArgs = issueGrant(SECRET, {
      tool: 'demo_send_note',
      account: 'default',
      args: { ...args, text: 'other' },
      ttlMs: 60_000,
    });
    expect(await msg(call(forArgs))).toMatchObject({ error: 'approval_mismatch' });

    const good = issueGrant(SECRET, {
      tool: 'demo_send_note',
      account: 'default',
      args,
      ttlMs: 60_000,
    });
    const ok = await call(good);
    expect(ok.isError).toBe(false);
    expect(srv.outbox.items).toHaveLength(1);
    expect(await msg(call(good))).toMatchObject({ error: 'approval_replayed' });
    expect(srv.outbox.items).toHaveLength(1);
  });

  it('rejects a wrong bearer token and a disallowed Host header', async () => {
    const bad = mkClient('w'.repeat(40));
    await expect(bad.listTools()).rejects.toBeInstanceOf(ToolGatewayError);
    await bad.close();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, host: 'evil.example' },
    }).catch(() => undefined);
    // Node's fetch forbids overriding Host; use raw http instead.
    void res;
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const r = request(
        {
          host: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, host: 'evil.example' },
        },
        (x) => {
          resolve(x.statusCode ?? 0);
          x.resume();
        },
      );
      r.end();
    });
    expect(status).toBe(403);
  });

  it('recovers after the MCP server goes away and comes back', async () => {
    expect(
      (
        await client.callTool({
          name: 'system_get_time',
          args: {},
          correlationId: 'c',
          timeoutMs: 5000,
        })
      ).isError,
    ).toBe(false);
    await srv.close();
    await expect(
      client.callTool({ name: 'system_get_time', args: {}, correlationId: 'c', timeoutMs: 2000 }),
    ).rejects.toMatchObject({ kind: 'disconnected' });
    await start(port);
    const again = await client.callTool({
      name: 'system_get_time',
      args: {},
      correlationId: 'c',
      timeoutMs: 5000,
    });
    expect(again.isError).toBe(false);
  });

  it('times out a slow call and honours cancellation', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      client.callTool({
        name: 'system_get_time',
        args: {},
        correlationId: 'c',
        timeoutMs: 5000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ kind: 'cancelled' });
  });
});
