/**
 * Harness latency benchmark: the real worker + gateway pieces in one process (Postgres, Redis/BullMQ, LISTEN/NOTIFY,
 * WhatsApp channel over the fake transport, scripted model), wired the way each process's main.ts wires them.
 * Measures the time the harness itself adds, not the model: inbound message -> reply sent, notification -> sent,
 * another process queueing a WhatsApp message -> sent, a follow-up's due time -> sent, and DB load while idle.
 *
 *   eval "$(./infrastructure/deployment/test-db.sh)"; BENCH=1 npx vitest run tests/bench/eda-latency.test.ts
 *
 * Written to run unchanged against older versions too (optional APIs are feature-detected), for before/after.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import * as db from '@alfred/database';
import { NotificationDispatcher, NotificationService } from '@alfred/integrations';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import { ResponsibilityService, Scheduler } from '@alfred/scheduler';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  createAgentRunHandler,
  createTaskQueue,
  OutboxDispatcher,
  Reaper,
  redisConnectionFromUrl,
  RunService,
  startTaskWorker,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { FakeTransport, WhatsAppChannel } from '@alfred/whatsapp';
import { resetDb, TEST_DB_URL, TEST_REDIS_URL, testPrisma } from '../helpers/db.js';

const run = process.env.BENCH && TEST_DB_URL && TEST_REDIS_URL ? describe : describe.skip;
const SECRET = 's'.repeat(40);
const OWNER = '923001234567';
const log = createLogger({ service: 'bench', level: 'silent' });
const N = Number(process.env.BENCH_N ?? 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const D = db as unknown as Record<string, unknown>;
const chan = (k: string) => D[k] as string | undefined;

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]!);
  return {
    n: s.length,
    p50: q(0.5),
    p95: q(0.95),
    max: Math.round(s[s.length - 1]!),
    mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
  };
};

run('harness latency (event-driven wake-ups vs polling)', () => {
  it('measures', { timeout: 15 * 60_000 }, async () => {
    const prisma = testPrisma();
    await resetDb(prisma);
    const tasks = new TaskService(prisma);
    const runs = new RunService(prisma, tasks);
    const approvals = new ApprovalService(prisma, tasks, { secret: SECRET });
    const handler = createAgentRunHandler({
      prisma,
      llm: new ScriptedProvider(Array.from({ length: 500 }, () => ({ text: 'Done.' }))),
      tools: {
        listTools: async () => [],
        callTool: async () => ({ isError: true, content: 'none' }),
      } as never,
      permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
      registry: defaultRegistry,
      limits: AgentLimits.parse({}),
      approvals,
      conversations: new ConversationService(prisma),
      memories: new MemoryService(prisma),
      timezone: 'Asia/Karachi',
      log,
    });
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const name = `bench-${randomUUID()}`;
    const queue = createTaskQueue(conn, name);
    const runner = new TaskRunner(
      prisma,
      tasks,
      { [AGENT_RUN_TASK]: handler },
      { workerId: 'bench' },
    );
    const worker = startTaskWorker(conn, runner, { queueName: name, concurrency: 2 });
    const dispatcher = new OutboxDispatcher(prisma, queue);
    const reaper = new Reaper(prisma, tasks, { [AGENT_RUN_TASK]: handler });
    const notifications = new NotificationService(prisma, { defaultTimezone: 'Asia/Karachi' });
    const scheduler = new Scheduler({ prisma, runs, notifications, timezone: 'Asia/Karachi' });
    const transport = new FakeTransport();
    const channel = new WhatsAppChannel(
      { prisma, transport, runs, approvals },
      // Deliberate waits off (the 2 s typing pause, send pacing): only what the harness adds is measured.
      { owner: `+${OWNER}`, quietMs: 0, outbox: { minGapMs: 0, jitterMs: 0, perMinute: 10_000 } },
      OWNER,
    );
    const notifier = new NotificationDispatcher(prisma, [channel.notificationChannel()]);

    // Wiring exactly as agent-worker/main.ts and whatsapp-gateway/main.ts do it in this version.
    const wakeable = D.wakeable as undefined | typeof db.wakeable;
    const nextExpiry = (approvals as unknown as { nextExpiry: () => Promise<Date | null> })
      .nextExpiry;
    const sweep = wakeable
      ? wakeable(
          async () => (await approvals.sweep(), nextExpiry.call(approvals)),
          () => undefined,
        )
      : undefined;
    const sweepTimer = sweep
      ? undefined
      : setInterval(() => void approvals.sweep().catch(() => undefined), 15_000);
    const C = {
      outbox: chan('NOTIFY_OUTBOX')!,
      runs: chan('NOTIFY_RUNS')!,
      notifications: chan('NOTIFY_NOTIFICATIONS'),
      outbound: chan('NOTIFY_OUTBOUND'),
      schedule: chan('NOTIFY_SCHEDULE'),
    };
    const call = (o: unknown, m: string) =>
      void (o as Record<string, (() => unknown) | undefined>)[m]?.call(o);
    const worker_ = db.listen(
      TEST_DB_URL!,
      [C.outbox, C.runs, C.schedule]
        .filter((x): x is string => !!x)
        .filter((c) => c !== C.runs || !!sweep),
      (c) => {
        if (c === C.outbox) {
          call(dispatcher, 'wake');
          call(reaper, 'wake');
        } else if (c === C.runs) sweep?.wake();
        else call(scheduler, 'wake');
      },
    );
    const gateway_ = db.listen(
      TEST_DB_URL!,
      [C.runs, C.notifications, C.outbound].filter((x): x is string => !!x),
      (c) => {
        if (c === C.runs) call(channel.settler, 'wake');
        else if (c === C.notifications) call(notifier, 'wake');
        else channel.outbox.kick();
      },
    );
    dispatcher.start();
    reaper.start();
    scheduler.start();
    sweep?.wake();
    await channel.start();
    notifier.start();
    await sleep(1500); // LISTEN connected, first passes done

    const sentCount = () => transport.sent.length;
    const untilSent = async (before: number, t0: number) => {
      for (let i = 0; i < 6000; i++) {
        if (sentCount() > before) return performance.now() - t0;
        await sleep(2);
      }
      throw new Error('nothing was sent within 12 s');
    };
    const out: Record<string, unknown> = {};

    // 1. Owner message -> agent run (scripted model) -> reply on WhatsApp.
    const chat: number[] = [];
    for (let i = 0; i < N; i++) {
      const before = sentCount();
      const t0 = performance.now();
      await transport.emit({
        id: `b${i}-${randomUUID()}`,
        chatIds: [`${OWNER}@c.us`],
        replyTo: `${OWNER}@c.us`,
        isGroup: false,
        isBroadcast: false,
        fromMe: false,
        timestampMs: Date.now(),
        text: `bench message ${i}`,
      });
      chat.push(await untilSent(before, t0));
      await sleep(200 + Math.random() * 300);
    }
    out.chatReply = stats(chat);

    // 2. A notification created by another process (worker reminder, mcp-server) -> on WhatsApp.
    const notif: number[] = [];
    for (let i = 0; i < N; i++) {
      const before = sentCount();
      const t0 = performance.now();
      await notifications.notify({
        kind: 'bench',
        dedupeKey: randomUUID(),
        title: 'Bench',
        body: `n${i}`,
        urgent: true,
      });
      notif.push(await untilSent(before, t0));
      await sleep(200 + Math.random() * 800);
    }
    out.notification = stats(notif);

    // 3. Another process queues a WhatsApp message directly (mcp-server tools, api) -> sent.
    const direct: number[] = [];
    for (let i = 0; i < N; i++) {
      const before = sentCount();
      const t0 = performance.now();
      await prisma.channelOutbound.create({
        data: { dedupeKey: `bench:${randomUUID()}`, kind: 'reply', text: `d${i}` },
      });
      direct.push(await untilSent(before, t0));
      await sleep(200 + Math.random() * 800);
    }
    out.crossProcessSend = stats(direct);

    // 4. A follow-up falls due -> reminder on WhatsApp: lateness after its due time.
    const resp = new ResponsibilityService(prisma, { timezone: 'Asia/Karachi' });
    const due: number[] = [];
    for (let i = 0; i < Math.max(3, Math.ceil(N / 2)); i++) {
      const { row } = await resp.add({ title: `bench follow-up ${i}` });
      const before = sentCount();
      const at = Date.now() + 1000;
      await prisma.responsibility.update({
        where: { id: row.id },
        data: { nextFollowUpAt: new Date(at) },
      });
      for (let k = 0; k < 15_000 && sentCount() === before; k++) await sleep(2);
      expect(sentCount()).toBeGreaterThan(before);
      due.push(Date.now() - at);
      await sleep(Math.random() * 1000);
    }
    out.followUpLateness = stats(due);

    // 5. Load while nothing happens: database transactions per minute, whole test database.
    await sleep(12_000); // Postgres flushes an idle backend's statistics up to 10 s late
    const commits = async () =>
      Number(
        (
          await prisma.$queryRaw<
            Array<{ n: bigint }>
          >`SELECT xact_commit AS n FROM pg_stat_database WHERE datname = current_database()`
        )[0]!.n,
      );
    // Table reads (sequential + index scans) are what polling costs; commits also include autovacuum and the like.
    const reads = async () =>
      Number(
        (
          await prisma.$queryRaw<
            Array<{ n: bigint }>
          >`SELECT coalesce(sum(seq_scan + coalesce(idx_scan, 0)), 0)::bigint AS n FROM pg_stat_user_tables`
        )[0]!.n,
      );
    const [c0, r0] = [await commits(), await reads()];
    // longer than the reconciliation interval (60 s), so the safety net is counted too
    const IDLE_MS = Number(process.env.BENCH_IDLE_MS ?? 150_000);
    await sleep(IDLE_MS);
    await sleep(2000); // let other backends flush their statistics
    const [c1, r1] = [await commits(), await reads()];
    out.idleTableReadsPerMinute = Math.round(((r1 - r0) * 60_000) / IDLE_MS);
    out.idleDbCommitsPerMinute = Math.round(((c1 - c0 - 2) * 60_000) / IDLE_MS);

    console.log('BENCH', JSON.stringify(out));
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(out, null, 2));

    dispatcher.stop();
    reaper.stop();
    scheduler.stop();
    sweep?.stop();
    clearInterval(sweepTimer);
    notifier.stop();
    await channel.stop();
    await worker_.close();
    await gateway_.close();
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await prisma.$disconnect();
  });
});
