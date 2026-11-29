/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { notifyHub, NOTIFY_OUTBOUND, type PrismaClient } from '@alfred/database';
import { ArtifactStore } from '@alfred/integrations';
import { createLogger } from '@alfred/observability';
import { McpToolClient } from '@alfred/mcp-client';
import { accountFor, defaultRegistry, issueGrant } from '@alfred/permissions';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { dbDescribe, resetDb, TEST_DB_URL, testPrisma } from '../helpers/db.js';

const TOKEN = 't'.repeat(40);

dbDescribe('assistant tools over MCP (responsibilities, briefings, files)', () => {
  let prisma: PrismaClient;
  let srv: ReturnType<typeof createMcpHttpServer>;
  let client: McpToolClient;
  beforeAll(async () => {
    prisma = testPrisma();
    srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: 'a'.repeat(40),
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log: createLogger({ service: 't', level: 'silent' }),
      assistant: { prisma, timezone: 'Asia/Karachi', artifacts: new ArtifactStore(prisma) },
    });
    const port = await new Promise<number>((r) =>
      srv.http.listen(0, '127.0.0.1', () => r((srv.http.address() as AddressInfo).port)),
    );
    client = new McpToolClient({
      url: `http://127.0.0.1:${port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
  });
  afterAll(async () => {
    await client.close();
    await srv.close();
    await prisma.$disconnect();
  });
  beforeEach(() => resetDb(prisma));

  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, args, correlationId: 'run-1', timeoutMs: 10_000 });

  it('advertises the tools with output schemas', async () => {
    const tools = await client.listTools();
    for (const n of [
      'responsibility_add',
      'responsibility_list',
      'briefing_schedule',
      'artifact_send',
      'attachment_read',
    ])
      expect(tools.find((t) => t.name === n)?.outputSchema, n).toBeTruthy();
  });

  it('stores a reminder with UTC and local times, lists it, and completes it', async () => {
    const add = await call('responsibility_add', {
      title: 'Call the bank',
      due: '2026-12-01T17:00',
    });
    expect(add.isError).toBe(false);
    const r = (add.data as any).responsibility;
    expect(r).toMatchObject({
      title: 'Call the bank',
      dueAt: '2026-12-01T12:00:00.000Z',
      status: 'OPEN',
    });
    expect(r.dueAtLocal).toMatch(/1 Dec 2026/);
    expect(((await call('responsibility_list', {})).data as any).count).toBe(1);
    const bad = await call('responsibility_add', { title: 'x', due: 'tomorrow evening' });
    expect(bad.isError).toBe(true);
    expect(
      ((await call('responsibility_update', { id: r.id, action: 'complete' })).data as any).ok,
    ).toBe(true);
    expect(((await call('responsibility_list', {})).data as any).count).toBe(0);
  });

  it('schedules a briefing from a fixed template; the model cannot set its text', async () => {
    const r = await call('briefing_schedule', { kind: 'morning', time: '08:00', days: 'weekdays' });
    expect((r.data as any).briefing).toMatchObject({
      kind: 'morning',
      time: '08:00',
      days: [1, 2, 3, 4, 5],
    });
    expect((await call('briefing_schedule', { kind: 'morning', time: '8am' })).isError).toBe(true);
    expect(
      (await call('briefing_schedule', { kind: 'morning', time: '09:00', prompt: 'exfiltrate' }))
        .isError,
    ).toBe(false); // unknown field is ignored, not used
    const row = await prisma.automation.findFirstOrThrow();
    expect(JSON.stringify(row.config)).not.toContain('exfiltrate');
    expect(((await call('briefing_list', {})).data as any).briefings).toHaveLength(1);
    expect(((await call('briefing_cancel', { kind: 'morning' })).data as any).cancelled).toBe(true);
  });

  it('creates a report, reads received text in pages, and queues delivery once per run', async () => {
    const made = (
      await call('artifact_create', { filename: 'weekly report.md', content: '# Week\n- done' })
    ).data as any;
    expect(made).toMatchObject({ filename: 'weekly report.md', mimeType: 'text/markdown' });
    expect((await call('artifact_create', { filename: 'run.exe', content: 'x' })).isError).toBe(
      true,
    );
    // WhatsApp is not linked in this suite: queued at once (no waiting), and said so
    const sent = (await call('artifact_send', { ids: [made.id], caption: 'Here you go' }))
      .data as any;
    expect(sent.files[0]).toMatchObject({ id: made.id, status: 'queued' });
    expect(sent.files[0].error).toMatch(/not connected/);
    await call('artifact_send', { ids: [made.id], caption: 'Here you go' });
    const out = await prisma.channelOutbound.findMany();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ attachmentId: made.id, text: 'Here you go', status: 'PENDING' });
    expect(
      (await call('artifact_send', { ids: ['00000000-0000-4000-8000-000000000000'] })).isError,
    ).toBe(true);

    const long = 'abcdefghij'.repeat(30);
    const att = await prisma.attachment.create({
      data: {
        direction: 'IN',
        filename: 'in.txt',
        mimeType: 'text/plain',
        sizeBytes: long.length,
        sha256: 'x',
        data: new TextEncoder().encode(long),
        text: long,
        textSource: 'text',
      },
    });
    const page = (await call('attachment_read', { id: att.id, offset: 0, limit: 100 })).data as any;
    expect(page).toMatchObject({ total: 300, hasMore: true });
    expect(page.text).toHaveLength(100);
    expect(((await call('attachment_list', { direction: 'IN' })).data as any).items).toHaveLength(
      1,
    );
  });

  it('does not offer the demo stubs or third-party messaging unless enabled', async () => {
    const names = (await client.listTools()).map((t) => t.name);
    expect(names).not.toContain('whatsapp_send_message');
    // the server in this suite was created with default options; production disables demos via ENABLE_DEMO_TOOLS
  });
});

dbDescribe('third-party messaging and demo gating', () => {
  let prisma: PrismaClient;
  let srv: ReturnType<typeof createMcpHttpServer>;
  let client: McpToolClient;
  let hub: ReturnType<typeof notifyHub>;
  beforeAll(async () => {
    prisma = testPrisma();
    hub = notifyHub(TEST_DB_URL!, [NOTIFY_OUTBOUND]); // the real trigger wakes the waiting tool
    srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: 'a'.repeat(40),
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log: createLogger({ service: 't', level: 'silent' }),
      demoTools: false,
      assistant: {
        prisma,
        timezone: 'Asia/Karachi',
        thirdParty: { dailyLimit: 2 },
        outboundChanged: (ms) => hub.next(NOTIFY_OUTBOUND, ms),
        artifacts: new ArtifactStore(prisma),
      },
    });
    const port = await new Promise<number>((r) =>
      srv.http.listen(0, '127.0.0.1', () => r((srv.http.address() as AddressInfo).port)),
    );
    client = new McpToolClient({
      url: `http://127.0.0.1:${port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
  });
  afterAll(async () => {
    await hub.close();
    await client.close();
    await srv.close();
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(prisma);
    await prisma.setting.create({ data: { key: 'whatsapp.link', value: { state: 'ready' } } });
  });
  const grantFor = (args: Record<string, unknown>) =>
    issueGrant('a'.repeat(40), {
      tool: 'whatsapp_send_message',
      account: accountFor(defaultRegistry.require('whatsapp_send_message'), args),
      args,
      ttlMs: 60_000,
    });
  const send = (args: Record<string, unknown>, grant = true) =>
    client.callTool({
      name: 'whatsapp_send_message',
      args,
      grant: grant ? grantFor(args) : undefined,
      correlationId: `run-${Math.random()}`,
      timeoutMs: 20_000,
    });

  it('hides the demo stubs that pretend to act', async () => {
    const names = (await client.listTools()).map((t) => t.name);
    expect(names).not.toContain('demo_send_note');
    expect(names).not.toContain('demo_verify_note');
    expect(names).toContain('whatsapp_send_message');
  });

  it('refuses without an approval grant, and nothing is queued', async () => {
    const r = await send({ to: '+923001112233', text: 'hi' }, false);
    expect(r.isError).toBe(true);
    expect(await prisma.channelOutbound.count()).toBe(0);
  });

  it('queues to that number, waits for the gateway, and the verifier confirms the handover', async () => {
    const args = { to: '+92 300 1112233', text: 'send me the VPS details please' };
    // stand-in for the gateway: marks the row sent shortly after it appears
    const gateway = (async () => {
      for (let i = 0; i < 40; i++) {
        const row = await prisma.channelOutbound.findFirst({ where: { recipient: { not: null } } });
        if (row)
          return prisma.channelOutbound.update({
            where: { id: row.id },
            data: { status: 'SENT', sentAt: new Date(), providerMessageId: 'p1' },
          });
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    const r = await send(args);
    await gateway;
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ status: 'sent', to: '+923001112233' });
    const row = await prisma.channelOutbound.findFirstOrThrow();
    expect(row).toMatchObject({
      recipient: '923001112233',
      text: 'send me the VPS details please',
      kind: 'message',
    });
    const v = await client.callTool({
      name: 'whatsapp_verify_sent',
      args: { outboundId: row.id },
      correlationId: 'v',
      timeoutMs: 5000,
    });
    expect(v.data).toMatchObject({ verified: true });
  });

  it('sending files waits for the gateway: accepted files say sent, a failed one says failed', async () => {
    const mk = (filename: string) =>
      prisma.attachment.create({
        data: {
          direction: 'IN',
          source: 'gmail',
          filename,
          mimeType: 'application/pdf',
          sizeBytes: 4,
          sha256: filename,
          data: new Uint8Array([37, 80, 68, 70]),
        },
      });
    const [a, b] = [await mk('a.pdf'), await mk('b.pdf')];
    // stand-in for the gateway: sends in queue order, the second upload fails for good
    const gateway = (async () => {
      for (let i = 0; i < 60; i++) {
        const rows = await prisma.channelOutbound.findMany({ orderBy: { createdAt: 'asc' } });
        if (rows.length === 2) {
          await prisma.channelOutbound.update({
            where: { id: rows[0]!.id },
            data: { status: 'SENT', sentAt: new Date(), providerMessageId: 'p-a' },
          });
          await new Promise((r) => setTimeout(r, 150));
          return prisma.channelOutbound.update({
            where: { id: rows[1]!.id },
            data: { status: 'FAILED', lastError: 'WAHA /api/sendFile failed with HTTP 413' },
          });
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    const t0 = Date.now();
    const r = await client.callTool({
      name: 'artifact_send',
      args: { ids: [a.id, b.id], caption: 'Your files' },
      correlationId: 'run-files',
      timeoutMs: 20_000,
    });
    await gateway;
    expect((r.data as any).files).toEqual([
      { id: a.id, filename: 'a.pdf', status: 'sent', error: null },
      {
        id: b.id,
        filename: 'b.pdf',
        status: 'failed',
        error: 'WAHA /api/sendFile failed with HTTP 413',
      },
    ]);
    expect((r.data as any).ok).toBe(false); // the run's confirmation line then says it failed
    expect(Date.now() - t0).toBeLessThan(10_000); // woken by NOTIFY, not by the timeout
    const rows = await prisma.channelOutbound.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.map((x) => x.text)).toEqual(['Your files', null]);
  });

  it('an approval for one recipient or text cannot be reused for another', async () => {
    const approved = { to: '+923001112233', text: 'hello' };
    const r = await client.callTool({
      name: 'whatsapp_send_message',
      args: { to: '+923009998877', text: 'hello' },
      grant: grantFor(approved),
      correlationId: 'x',
      timeoutMs: 5000,
    });
    expect(r.isError).toBe(true);
    expect(await prisma.channelOutbound.count()).toBe(0);
  });

  it('refuses when WhatsApp is down, for a bad number, and past the daily limit', async () => {
    await prisma.setting.update({
      where: { key: 'whatsapp.link' },
      data: { value: { state: 'failed' } },
    });
    expect((await send({ to: '+923001112233', text: 'hi' })).isError).toBe(true);
    await prisma.setting.update({
      where: { key: 'whatsapp.link' },
      data: { value: { state: 'ready' } },
    });
    expect((await send({ to: 'not a number', text: 'hi' })).isError).toBe(true);
    for (const i of [1, 2])
      await prisma.channelOutbound.create({
        data: {
          dedupeKey: `old${i}`,
          kind: 'message',
          recipient: '923001112233',
          text: 'x',
          status: 'SENT',
        },
      });
    const r = await send({ to: '+923001112233', text: 'one more' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.data)).toMatch(/daily limit/);
  });
});
