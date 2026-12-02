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
    await resetDb(prisma);
    const tasks = new TaskService(prisma);
    const services = {
      prisma,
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
    expect(answer).toMatch(/^Done, not double-checked: demo send note/);
  });

  it('diagnostics report per-model usage, stage latency and LLM failures without any message text', async () => {
    const run = await prisma.agentRun.create({
      data: {
        correlationId: 'c',
        origin: 'whatsapp',
        profile: 'chat',
        status: 'FAILED',
        failureReason: 'llm_rate_limit',
      },
    });
    await prisma.modelUsage.createMany({
      data: [
        {
          runId: run.id,
          provider: 'groq',
          model: 'openai/gpt-oss-120b',
          inputTokens: 4000,
          outputTokens: 300,
          estimatedCostUsd: 0,
          latencyMs: 900,
        },
        {
          runId: run.id,
          provider: 'groq',
          model: 'openai/gpt-oss-120b',
          inputTokens: 5000,
          outputTokens: 2048,
          estimatedCostUsd: 0,
          latencyMs: 4100,
        },
      ],
    });
    const task = await prisma.task.create({
      data: { type: 'agent.run', payload: {}, correlationId: 'c' },
    });
    await prisma.taskEvent.createMany({
      data: [
        {
          taskId: task.id,
          type: 'agent.llm',
          data: {
            model: 'm',
            attempts: 3,
            waitedMs: 30000,
            finishReason: 'length',
            remainingTokens: 120,
          },
        },
        {
          taskId: task.id,
          type: 'agent.llm',
          data: {
            model: 'c',
            provider: 'cloudflare',
            switches: [{ from: 'groq:g', reason: 'rate_limit' }],
            inputTokens: 5200,
            outputTokens: 210,
            neurons: 180,
            latencyMs: 2900,
            waitedMs: 0,
            routing: {
              why: 'switched:tpm',
              priority: 'interactive',
              estimatedInputTokens: 5600,
              estimatedOutputTokens: 300,
              estimatedNeurons: 199,
              considered: [],
            },
          },
        },
        {
          taskId: task.id,
          type: 'agent.llm.failed',
          data: { kind: 'rate_limit', status: 429, message: 'rate limited' },
        },
      ],
    });
    await prisma.taskEvent.createMany({
      data: [
        {
          taskId: task.id,
          type: 'agent.tools.selected',
          data: { mode: 'shadow', tools: ['memory_search'], latencyMs: 80 },
        },
        {
          taskId: task.id,
          type: 'agent.llm',
          data: { inputTokens: 700, neurons: 20, discovery: true },
        },
        { taskId: task.id, type: 'agent.tools.loaded', data: { via: 'use_tools' } },
        { taskId: task.id, type: 'agent.tool.requested', data: { tool: 'use_tools' } },
        { taskId: task.id, type: 'agent.tool.requested', data: { tool: 'memory_search' } },
        { taskId: task.id, type: 'agent.tool.requested', data: { tool: 'lms_grades' } },
      ],
    });
    const r = await api('GET', '/v1/diagnostics/llm?hours=24');
    expect(r.status).toBe(200);
    const d = await json(r);
    expect(
      d.modelUsage.find((m: { model: string }) => m.model === 'openai/gpt-oss-120b'),
    ).toMatchObject({
      model: 'openai/gpt-oss-120b',
      calls: 2,
      maxIn: 5000,
      maxOut: 2048,
    });
    expect(d.toolDiscovery).toMatchObject({
      discoveryCalls: 1,
      runsWithDiscovery: 1,
      discoveryLlmCalls: 1,
      discoveryInputTokens: 700,
      discoveryNeurons: 20,
      loadedDuringRuns: { use_tools: 1 },
    });
    expect(d.toolSelector).toMatchObject([
      {
        mode: 'shadow',
        selections: 1,
        failures: 0,
        p50LatencyMs: 80,
        avgPicked: 1,
        called: 2,
        calledAndPicked: 1,
      },
    ]);
    expect(d.toolModes).toMatchObject([{ mode: 'none', runs: 3 }]);
    expect(d.runs.find((x: { profile: string }) => x.profile === 'chat')).toMatchObject({
      status: 'FAILED',
      n: 1,
    });
    expect(d.runFailures).toContainEqual({ reason: 'llm_rate_limit', n: 1 });
    expect(d.providerSwitches).toEqual([
      { from: 'groq:g', reason: 'rate_limit', answeredBy: 'cloudflare', n: 1 },
    ]);
    expect(d.routing).toEqual([
      {
        provider: 'cloudflare',
        model: 'c',
        why: 'switched:tpm',
        priority: 'interactive',
        calls: 1,
        avgEstimatedIn: 5600,
        avgActualIn: 5200,
        avgEstimatedOut: 300,
        avgActualOut: 210,
        cachedIn: 0,
        estimatedNeurons: 199,
        neurons: 180,
        p50LatencyMs: 2900,
        totalWaitedMs: 0,
      },
    ]);
    expect(d.recentRouting).toMatchObject([{ provider: 'cloudflare', neurons: 180 }]);
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const latency = await api('GET', `/v1/diagnostics/latency?from=${from}`);
    expect(latency.status).toBe(200);
    expect((await json(latency)).whatsappRepliesByFailover).toEqual([]);
    expect(d.llmEvents[0]).toMatchObject({
      retriedCalls: 1,
      totalWaitedMs: 30000,
      truncatedByTokenLimit: 1,
      minRemainingTokens: 120,
    });
    expect(d.recentLlmFailures).toContainEqual(
      expect.objectContaining({ kind: 'rate_limit', status: 429 }),
    );
    expect(JSON.stringify(d)).not.toMatch(/content/);
    expect((await api('GET', '/v1/diagnostics/llm?hours=9999')).status).toBe(400);
  });

  it('latency diagnostics measure real stages between two instants, with no message text', async () => {
    const t = (s: number) => new Date(Date.parse('2026-11-20T10:00:00Z') + s * 1000);
    const run = await prisma.agentRun.create({
      data: {
        correlationId: 'l',
        origin: 'whatsapp',
        profile: 'chat',
        status: 'SUCCEEDED',
        createdAt: t(3),
        finishedAt: t(6),
      },
    });
    await prisma.task.create({
      data: {
        type: 'agent.run',
        payload: {},
        correlationId: 'l',
        runId: run.id,
        startedAt: t(3.2),
      },
    });
    for (const [id, at] of [
      ['m1', 0],
      ['m2', 1],
    ] as const)
      await prisma.channelMessage.create({
        data: {
          channel: 'whatsapp',
          externalId: id,
          chatId: 'c',
          kind: 'text',
          text: 'secret words',
          status: 'HANDLED',
          runId: run.id,
          sentAt: t(at),
          receivedAt: t(at),
        },
      });
    await prisma.channelOutbound.create({
      data: {
        dedupeKey: `run:${run.id}:SUCCEEDED`,
        kind: 'reply',
        text: 'secret reply',
        status: 'SENT',
        sentAt: t(6.5),
      },
    });
    const n = await prisma.notification.create({
      data: {
        kind: 'k',
        dedupeKey: 'x',
        title: 't',
        body: 'b',
        status: 'DELIVERED',
        createdAt: t(10),
        availableAt: t(10),
      },
    });
    await prisma.channelOutbound.create({
      data: {
        dedupeKey: `notif:${n.id}`,
        kind: 'followup',
        text: 'x',
        status: 'SENT',
        sentAt: t(10.2),
      },
    });
    const d = await json(
      await api(
        'GET',
        `/v1/diagnostics/latency?from=${t(-60).toISOString()}&to=${t(60).toISOString()}`,
      ),
    );
    expect(d.whatsappReplies).toMatchObject({
      replies: 1,
      pauseP50Ms: 2000,
      queueP50Ms: 200,
      agentP50Ms: 2800,
      deliveryP50Ms: 500,
      totalP50Ms: 6500,
      repliesFromBursts: 1,
    });
    expect(d.notifications).toMatchObject({ delivered: 1, deliveryP50Ms: 200 });
    expect(d.messageGaps).toMatchObject({ messagesAfterAnother: 1, within1s: 0, within2s: 1 });
    expect(JSON.stringify(d)).not.toMatch(/secret/);
    expect((await api('GET', '/v1/diagnostics/latency?from=2026-01-01&to=2026-11-01')).status).toBe(
      400,
    );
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

  it('is single-user by construction: no user, tenant or account-scoping columns exist', async () => {
    const cols = await prisma.$queryRaw<Array<{ t: string; c: string }>>`
      SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('userId', 'tenantId', 'organizationId', 'ownerId')`;
    expect(cols).toEqual([]);
    const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'
        AND tablename IN ('users', 'tenants', 'organizations', 'subscriptions', 'customers')`;
    expect(tables).toEqual([]);
  });

  it('conversation history is readable', async () => {
    const convs = (await json(await api('GET', '/v1/conversations'))).conversations;
    expect(convs.length).toBeGreaterThan(0);
    const msgs = await json(await api('GET', `/v1/conversations/${convs[0].id}/messages`));
    expect(msgs.messages[0]).toMatchObject({ role: 'USER' });
  });
});
