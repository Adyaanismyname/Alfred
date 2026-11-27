/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { createLogger } from '@alfred/observability';
import { McpToolClient } from '@alfred/mcp-client';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';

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
      assistant: { prisma, timezone: 'Asia/Karachi' },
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
    await call('artifact_send', { id: made.id, caption: 'Here you go' });
    await call('artifact_send', { id: made.id, caption: 'Here you go' });
    const out = await prisma.channelOutbound.findMany();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ attachmentId: made.id, text: 'Here you go', status: 'PENDING' });
    expect(
      (await call('artifact_send', { id: '00000000-0000-4000-8000-000000000000' })).isError,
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
});
