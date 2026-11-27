/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads dynamic JSON responses */
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import type { ToolGateway } from '@alfred/agent-core';
import type { PrismaClient } from '@alfred/database';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  createAgentRunHandler,
  RunService,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { AppModule } from './app.module.js';
import { dbDescribe, resetDb, testPrisma } from '../../../tests/helpers/db.js';

const TOKEN = 'o'.repeat(40);
const SECRET = 'a'.repeat(40);
const NOTE = { recipient: 'prof@uni.edu', text: 'hello' };

dbDescribe('API over HTTP (Nest + real services + Postgres)', () => {
  const prisma: PrismaClient = testPrisma();
  let app: INestApplication;
  let base = '';
  let ownerId = '';
  let runner: TaskRunner;
  let llm: ScriptedProvider;
  const sent: unknown[] = [];

  const gateway: ToolGateway = {
    listTools: async () => [
      { name: 'demo_send_note', inputSchema: { type: 'object', properties: {} } },
      { name: 'system_get_time', inputSchema: { type: 'object', properties: {} } },
    ],
    callTool: async (r) => {
      sent.push(r.args);
      return { isError: false, data: { queued: true } };
    },
  };

  beforeAll(async () => {
    ownerId = (await resetDb(prisma)).id;
    const tasks = new TaskService(prisma);
    const services = {
      prisma,
      ownerId,
      tasks,
      runs: new RunService(prisma, tasks),
      approvals: new ApprovalService(prisma, tasks, { secret: SECRET }),
      memories: new MemoryService(prisma),
      conversations: new ConversationService(prisma),
    };
    llm = new ScriptedProvider([]);
    runner = new TaskRunner(
      prisma,
      tasks,
      {
        [AGENT_RUN_TASK]: createAgentRunHandler({
          prisma,
          llm,
          tools: gateway,
          registry: defaultRegistry,
          limits: AgentLimits.parse({}),
          permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
          approvals: services.approvals,
          conversations: services.conversations,
          memories: services.memories,
          timezone: 'Asia/Karachi',
        }),
      },
      { workerId: 'w', heartbeatMs: 20 },
    );
    app = await NestFactory.create(
      AppModule.register({
        config: { ownerToken: TOKEN, openApiEnabled: false },
        log: createLogger({ service: 't', level: 'silent' }),
        checks: [],
        gateway,
        services,
      }),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    sent.length = 0;
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  const api = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    token: string | null = TOKEN,
  ) =>
    fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async (r: Response) => (await r.json()) as Record<string, any>;

  it('rejects every stateful route without the owner token', async () => {
    for (const [m, p] of [
      ['GET', '/v1/runs'],
      ['POST', '/v1/runs'],
      ['GET', '/v1/tasks'],
      ['GET', '/v1/approvals'],
      ['GET', '/v1/memories'],
      ['GET', '/v1/conversations'],
    ] as const)
      expect(
        (await api(m, p, m === 'POST' ? { message: 'x' } : undefined, {}, null)).status,
        `${m} ${p}`,
      ).toBe(401);
  });

  it('validates input and ids at the boundary', async () => {
    expect((await api('POST', '/v1/runs', { message: '' })).status).toBe(400);
    expect((await api('POST', '/v1/runs', { message: 'x'.repeat(9000) })).status).toBe(400);
    expect((await api('POST', '/v1/runs', { message: 'hi', profile: 'turbo' })).status).toBe(400);
    expect(
      (
        await api(
          'POST',
          '/v1/runs',
          { message: 'hi' },
          { 'idempotency-key': 'bad key with spaces' },
        )
      ).status,
    ).toBe(400);
    expect((await api('GET', '/v1/runs/not-a-uuid')).status).toBe(400);
    expect((await api('GET', '/v1/runs/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('POST /v1/runs returns 202 immediately with ids, and is idempotent', async () => {
    const a = await api(
      'POST',
      '/v1/runs',
      { message: 'hello there' },
      { 'idempotency-key': 'req-1' },
    );
    expect(a.status).toBe(202);
    const ra = await json(a);
    expect(ra).toMatchObject({ created: true });
    const b = await json(
      await api('POST', '/v1/runs', { message: 'hello there' }, { 'idempotency-key': 'req-1' }),
    );
    expect(b).toMatchObject({ runId: ra.runId, created: false });
    const t = await json(await api('GET', `/v1/tasks/${ra.taskId}`));
    expect(t.task).toMatchObject({ status: 'QUEUED', type: 'agent.run' });
    // drain it so later tests start clean
    llm.requests.length = 0;
    (llm as unknown as { steps: unknown[] }).steps.push({ text: 'hi!' });
    await runner.process(ra.taskId);
    const done = await json(await api('GET', `/v1/runs/${ra.runId}`));
    expect(done).toMatchObject({ answer: 'hi!', run: { status: 'SUCCEEDED' } });
  });

  it('full approval flow over HTTP; grants never leave the API; second decision is a 409', async () => {
    (llm as unknown as { steps: unknown[] }).steps.push(
      { toolCalls: [{ id: 'n1', name: 'demo_send_note', arguments: NOTE }] },
      { text: 'Queued.' },
    );
    const r = await json(await api('POST', '/v1/runs', { message: 'tell the prof' }));
    await runner.process(r.taskId);

    const view = await json(await api('GET', `/v1/runs/${r.runId}`));
    expect(view.run.task.status).toBe('WAITING_APPROVAL');
    expect(view.approvals).toHaveLength(1);
    expect(view.approvals[0]).toMatchObject({
      status: 'PENDING',
      tool: 'demo_send_note',
      args: NOTE,
    });
    const id = view.approvals[0].id;
    expect(sent).toHaveLength(0);

    const listed = await json(await api('GET', '/v1/approvals?status=PENDING'));
    expect(listed.approvals.map((a: { id: string }) => a.id)).toContain(id);

    const ok = await api('POST', `/v1/approvals/${id}/approve`);
    expect(ok.status).toBe(201);
    const body = JSON.stringify(await ok.json());
    expect(body).not.toMatch(/grant|signature|nonce/i);
    expect(JSON.stringify(await json(await api('GET', '/v1/approvals')))).not.toMatch(
      /"grant"|signature|nonce/i,
    );
    expect((await api('POST', `/v1/approvals/${id}/approve`)).status).toBe(409);
    expect((await api('POST', `/v1/approvals/${id}/reject`)).status).toBe(409);

    await runner.process(r.taskId);
    expect(sent).toEqual([NOTE]);
    const answer = (await json(await api('GET', `/v1/runs/${r.runId}`))).answer as string;
    expect(answer).toContain('Queued.');
    // no independent verifier exists for this stub tool, so the harness says so instead of implying certainty
    expect(answer).toMatch(/demo_send_note: executed, not independently verified/);
  });

  it('cancel and event timeline endpoints work; reconcile refuses tasks that are not awaiting it', async () => {
    const r = await json(await api('POST', '/v1/runs', { message: 'never runs' }));
    const c = await api('POST', `/v1/tasks/${r.taskId}/cancel`);
    expect(c.status).toBe(202);
    expect(await json(c)).toEqual({ result: 'cancelled' });
    expect((await json(await api('GET', `/v1/tasks/${r.taskId}`))).task.status).toBe('CANCELLED');
    const ev = await json(await api('GET', `/v1/tasks/${r.taskId}/events`));
    expect(ev.events.map((e: { type: string }) => e.type)).toEqual(['created', 'status.cancelled']);
    expect(
      (
        await api('POST', `/v1/tasks/${r.taskId}/reconcile`, {
          toolCallId: 'x',
          resolution: 'performed',
        })
      ).status,
    ).toBe(409);
  });

  it('memories: inspect, add (confirmed), edit, confirm a proposal, delete; credentials refused', async () => {
    const created = await json(
      await api('POST', '/v1/memories', {
        kind: 'PREFERENCE',
        content: 'Prefers morning briefings',
      }),
    );
    expect(created.memory).toMatchObject({ status: 'CONFIRMED', source: 'USER_STATED' });
    expect(
      (
        await api('POST', '/v1/memories', {
          kind: 'FACT',
          content: 'my password is hunter2hunter2',
        })
      ).status,
    ).toBe(409);

    const proposal = await prisma.memory.create({
      data: {
        userId: ownerId,
        kind: 'FACT',
        content: 'maybe likes chess',
        status: 'PROPOSED',
        source: 'LLM_INFERRED',
      },
    });
    const proposed = await json(await api('GET', '/v1/memories?status=PROPOSED'));
    expect(proposed.memories.map((m: { id: string }) => m.id)).toEqual([proposal.id]);
    expect((await api('POST', `/v1/memories/${proposal.id}/confirm`)).status).toBe(204);
    const edited = await json(
      await api('PATCH', `/v1/memories/${proposal.id}`, { content: 'likes chess' }),
    );
    expect(edited.memory).toMatchObject({
      content: 'likes chess',
      status: 'CONFIRMED',
      source: 'USER_CONFIRMED',
    });
    expect((await json(await api('GET', '/v1/memories?q=chess'))).memories).toHaveLength(1);
    expect((await api('DELETE', `/v1/memories/${proposal.id}`)).status).toBe(204);
    expect((await api('DELETE', `/v1/memories/${proposal.id}`)).status).toBe(404);
  });

  it("single-owner isolation: another user's data is invisible, not merely forbidden", async () => {
    const other = await prisma.user.create({ data: { displayName: 'Someone else' } });
    const run = await prisma.agentRun.create({
      data: { userId: other.id, correlationId: 'c', origin: 'system', profile: 'fast' },
    });
    const conv = await prisma.conversation.create({ data: { userId: other.id } });
    const mem = await prisma.memory.create({
      data: {
        userId: other.id,
        kind: 'FACT',
        content: 'secret',
        source: 'USER_STATED',
        status: 'CONFIRMED',
      },
    });
    expect((await api('GET', `/v1/runs/${run.id}`)).status).toBe(404);
    expect((await api('GET', `/v1/conversations/${conv.id}/messages`)).status).toBe(404);
    expect((await api('DELETE', `/v1/memories/${mem.id}`)).status).toBe(404);
    expect(JSON.stringify(await json(await api('GET', '/v1/memories')))).not.toContain('secret');
  });

  it('conversation history is readable', async () => {
    const convs = (await json(await api('GET', '/v1/conversations'))).conversations;
    expect(convs.length).toBeGreaterThan(0);
    const msgs = await json(await api('GET', `/v1/conversations/${convs[0].id}/messages`));
    expect(msgs.messages[0]).toMatchObject({ role: 'USER' });
  });
});
