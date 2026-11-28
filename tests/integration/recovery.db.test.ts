/**
 * Crash, restart and race recovery of the event-driven consumers, against real Postgres. Each test simulates a process
 * dying by stopping a consumer and starting a fresh instance, as a restart would.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  listen,
  missingWakeupTriggers,
  NOTIFY_SCHEDULE,
  wakeable,
  wakeupDefaults,
  type PrismaClient,
} from '@alfred/database';
import { NotificationDispatcher, NotificationService } from '@alfred/integrations';
import { appendMessage } from '@alfred/memory';
import { ResponsibilityService, Scheduler, upsertBriefing } from '@alfred/scheduler';
import {
  ApprovalService,
  OutboxDispatcher,
  Reaper,
  RunService,
  TaskService,
} from '@alfred/task-engine';
import { FakeTransport, WhatsAppChannel } from '@alfred/whatsapp';
import { dbDescribe, resetDb, TEST_DB_URL, testPrisma } from '../helpers/db.js';

const TZ = 'Asia/Karachi';
const OWNER = '923001234567';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean> | boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return true;
    await sleep(25);
  }
  return false;
}

dbDescribe('recovery of event consumers (crash, restart, races)', () => {
  let prisma: PrismaClient;
  const stops: Array<() => unknown> = [];
  beforeAll(() => void (prisma = testPrisma()));
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDb(prisma));
  afterEach(async () => {
    for (const s of stops.splice(0)) await s();
    wakeupDefaults.reconcileMs = 60_000;
  });
  const notifications = () => new NotificationService(prisma, { defaultTimezone: TZ });
  const counting = () => {
    const sent: string[] = [];
    return { sent, ch: { name: 'test', send: async (n: { id: string }) => void sent.push(n.id) } };
  };

  it('every wake-up trigger is installed, and a missing one is detected', async () => {
    expect(await missingWakeupTriggers(prisma)).toEqual([]);
    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe('DROP TRIGGER notifications_notify ON notifications');
        expect(await missingWakeupTriggers(tx)).toEqual(['notifications_notify']);
        throw new Error('rollback');
      })
      .catch(() => undefined);
    expect(await missingWakeupTriggers(prisma)).toEqual([]);
  });

  it('LISTEN survives its connection being killed and replays a wake-up for what it missed', async () => {
    const seen: number[] = [];
    const l = listen(TEST_DB_URL!, [NOTIFY_SCHEDULE], () => void seen.push(Date.now()));
    stops.push(() => l.close());
    expect(await until(() => seen.length >= 1)).toBe(true); // fires once on connect
    await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND query = 'LISTEN alfred_schedule' AND pid <> pg_backend_pid()`;
    const before = seen.length;
    await new ResponsibilityService(prisma, { timezone: TZ }).add({ title: 'while disconnected' }); // NOTIFY lost
    expect(await until(() => seen.length > before, 10_000)).toBe(true); // reconnect + replay
    const again = seen.length;
    await new ResponsibilityService(prisma, { timezone: TZ }).add({ title: 'after reconnect' });
    expect(await until(() => seen.length > again, 2000)).toBe(true); // live again
  }, 20_000);

  it('a rolled-back write never wakes anyone; only a commit does', async () => {
    const seen: string[] = [];
    const l = listen(TEST_DB_URL!, [NOTIFY_SCHEDULE], (c) => void seen.push(c));
    stops.push(() => l.close());
    await until(() => seen.length >= 1);
    seen.length = 0;
    await prisma
      .$transaction(async (tx) => {
        await tx.responsibility.create({ data: { title: 'never committed' } });
        throw new Error('crash before commit');
      })
      .catch(() => undefined);
    await sleep(500);
    expect(seen).toEqual([]);
    expect(await prisma.responsibility.count()).toBe(0);
    await prisma.responsibility.create({ data: { title: 'committed' } });
    expect(await until(() => seen.length === 1, 2000)).toBe(true);
  });

  it('a commit made while the consumer was down is processed when it starts', async () => {
    for (let i = 0; i < 3; i++)
      await notifications().notify({
        kind: 'k',
        dedupeKey: `d${i}`,
        title: 't',
        body: `b${i}`,
        urgent: true,
      });
    const c = counting();
    const d = new NotificationDispatcher(prisma, [c.ch]);
    d.start();
    stops.push(() => d.stop());
    expect(await until(() => c.sent.length === 3)).toBe(true);
  });

  it('a lost NOTIFY (no listener at all) is caught by reconciliation', async () => {
    wakeupDefaults.reconcileMs = 400;
    const c = counting();
    const d = new NotificationDispatcher(prisma, [c.ch]); // started, but nothing will ever wake it
    d.start();
    stops.push(() => d.stop());
    await sleep(100);
    await notifications().notify({
      kind: 'k',
      dedupeKey: 'lost',
      title: 't',
      body: 'b',
      urgent: true,
    });
    expect(await until(() => c.sent.length === 1, 3000)).toBe(true);
  });

  it('one-shot timers are rebuilt from the database after a restart', async () => {
    // follow-up due in 1.5 s; the first scheduler "crashes" before it is due
    const { row } = await new ResponsibilityService(prisma, { timezone: TZ }).add({
      title: 'Call the bank',
    });
    const due = Date.now() + 1500;
    await prisma.responsibility.update({
      where: { id: row.id },
      data: { nextFollowUpAt: new Date(due) },
    });
    const runs = new RunService(prisma, new TaskService(prisma));
    const a = new Scheduler({ prisma, runs, notifications: notifications(), timezone: TZ });
    a.start();
    await sleep(200);
    a.stop();
    const b = new Scheduler({ prisma, runs, notifications: notifications(), timezone: TZ });
    b.start();
    stops.push(() => b.stop());
    expect(await until(async () => (await prisma.notification.count()) === 1, 5000)).toBe(true);
    const n = await prisma.notification.findFirstOrThrow();
    expect(n.createdAt.getTime()).toBeGreaterThanOrEqual(due - 50);
    expect(n.createdAt.getTime() - due).toBeLessThan(1000);

    // a notification deferred to a later time, dispatcher restarted in between
    const later = Date.now() + 1200;
    await prisma.notification.create({
      data: {
        kind: 'k',
        dedupeKey: 'deferred',
        title: 't',
        body: 'b',
        availableAt: new Date(later),
      },
    });
    const c = counting();
    const d1 = new NotificationDispatcher(prisma, [c.ch]);
    d1.start();
    await sleep(100);
    d1.stop();
    const d2 = new NotificationDispatcher(prisma, [c.ch]);
    d2.start();
    stops.push(() => d2.stop());
    expect(await until(() => c.sent.length === 2, 4000)).toBe(true); // the first + the deferred one
    expect(Date.now()).toBeGreaterThanOrEqual(later);
  }, 15_000);

  it('an approval that expires while the worker is down is expired, and its run resumed, at startup or on time', async () => {
    const tasks = new TaskService(prisma);
    const approvals = new ApprovalService(prisma, tasks, { secret: 's'.repeat(40) });
    const mk = async (expiresInMs: number) => {
      const s = await new RunService(prisma, tasks).start({ message: 'x', origin: 'api' });
      await prisma.task.update({ where: { id: s.taskId }, data: { status: 'WAITING_APPROVAL' } });
      await prisma.outboxEvent.deleteMany();
      await prisma.approval.create({
        data: {
          runId: s.runId,
          providerCallId: randomUUID(),
          tool: 'demo_send_note',
          account: 'default',
          args: {},
          actionHash: 'h',
          expiresAt: new Date(Date.now() + expiresInMs),
        },
      });
      return s;
    };
    const overdue = await mk(-60_000);
    const soon = await mk(1200);
    const sweep = wakeable(
      async () => (await approvals.sweep(), approvals.nextExpiry()),
      () => undefined,
    );
    stops.push(() => sweep.stop());
    sweep.wake(); // worker start
    const status = async (taskId: string) =>
      (await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).status;
    expect(await until(async () => (await status(overdue.taskId)) === 'QUEUED', 2000)).toBe(true);
    expect(await status(soon.taskId)).toBe('WAITING_APPROVAL');
    expect(await until(async () => (await status(soon.taskId)) === 'QUEUED', 4000)).toBe(true);
    expect(await prisma.approval.count({ where: { status: 'EXPIRED' } })).toBe(2);
  });

  it('WhatsApp channel startup: buffered messages, finished runs and a send cut off by a crash are all handled', async () => {
    const tasks = new TaskService(prisma);
    const runs = new RunService(prisma, tasks);
    // a finished run whose reply was never sent (gateway died after the run finished)
    const done = await runs.start({ message: 'hi', origin: 'whatsapp' });
    const run = await prisma.agentRun.findUniqueOrThrow({ where: { id: done.runId } });
    await appendMessage(
      prisma,
      run.conversationId!,
      'ASSISTANT',
      'The answer you waited for.',
      run.id,
    );
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: 'SUCCEEDED' } });
    // a message the inbox had buffered but not yet acted on
    await prisma.channelMessage.create({
      data: {
        channel: 'whatsapp',
        externalId: 'buffered-1',
        chatId: `${OWNER}@c.us`,
        kind: 'text',
        text: 'remind me to call mum',
        status: 'BUFFERED',
        sentAt: new Date(Date.now() - 10_000),
        receivedAt: new Date(Date.now() - 10_000),
      },
    });
    // a send that was in flight when the process died 3 minutes ago
    await prisma.channelOutbound.create({
      data: {
        dedupeKey: 'crashed-send',
        kind: 'reply',
        text: 'sent at least once',
        status: 'SENDING',
        availableAt: new Date(Date.now() - 180_000),
      },
    });
    const transport = new FakeTransport();
    const ch = new WhatsAppChannel(
      {
        prisma,
        transport,
        runs,
        approvals: new ApprovalService(prisma, tasks, { secret: 's'.repeat(40) }),
      },
      { owner: `+${OWNER}`, quietMs: 0, outbox: { minGapMs: 0, jitterMs: 0 } },
      OWNER,
    );
    await ch.start();
    stops.push(() => ch.stop());
    const texts = () => transport.sent.map((s) => s.text);
    expect(
      await until(
        () =>
          texts().includes('The answer you waited for.') && texts().includes('sent at least once'),
      ),
    ).toBe(true);
    expect(await until(async () => (await prisma.agentRun.count()) === 2)).toBe(true); // the buffered message started a run
  });

  it('two workers starting at once after downtime: overdue work runs exactly once', async () => {
    const resp = new ResponsibilityService(prisma, { timezone: TZ });
    for (const t of ['A', 'B', 'C']) {
      const { row } = await resp.add({ title: `overdue ${t}` });
      await prisma.responsibility.update({
        where: { id: row.id },
        data: { nextFollowUpAt: new Date(Date.now() - 3 * 3600_000) },
      });
    }
    await upsertBriefing(prisma, {
      kind: 'morning',
      time: '08:00',
      days: [0, 1, 2, 3, 4, 5, 6],
      timezone: TZ,
    });
    await prisma.automation.updateMany({ data: { nextRunAt: new Date(Date.now() - 10 * 60_000) } });
    const make = () =>
      new Scheduler({
        prisma,
        runs: new RunService(prisma, new TaskService(prisma)),
        notifications: notifications(),
        timezone: TZ,
      });
    const [w1, w2] = [make(), make()];
    w1.start();
    w2.start();
    stops.push(
      () => w1.stop(),
      () => w2.stop(),
    );
    expect(
      await until(
        async () =>
          (await prisma.notification.count()) === 3 && (await prisma.agentRun.count()) === 1,
      ),
    ).toBe(true);
    await sleep(500);
    expect(await prisma.notification.count()).toBe(3);
    expect(await prisma.agentRun.count()).toBe(1);
    expect((await prisma.responsibility.findMany()).map((r) => r.followUpCount)).toEqual([1, 1, 1]);
  });

  it('concurrent dispatchers deliver every event exactly once', async () => {
    for (let i = 0; i < 30; i++)
      await notifications().notify({
        kind: 'k',
        dedupeKey: `n${i}`,
        title: 't',
        body: 'b',
        urgent: true,
      });
    const c = counting();
    const [a, b] = [
      new NotificationDispatcher(prisma, [c.ch]),
      new NotificationDispatcher(prisma, [c.ch]),
    ];
    await Promise.all([a.tick(), b.tick(), a.tick(), b.tick()]);
    expect(c.sent).toHaveLength(30);
    expect(new Set(c.sent).size).toBe(30);

    const tasks = new TaskService(prisma);
    for (let i = 0; i < 40; i++)
      await tasks.create({ type: 't', payload: {}, correlationId: `c${i}` });
    const added: string[] = [];
    const queue = {
      add: async (_n: string, _d: unknown, o?: { jobId?: string }) => void added.push(o!.jobId!),
    };
    const [d1, d2] = [
      new OutboxDispatcher(prisma, queue as never, { batch: 7 }),
      new OutboxDispatcher(prisma, queue as never, { batch: 7 }),
    ];
    d1.start();
    d2.start();
    stops.push(
      () => d1.stop(),
      () => d2.stop(),
    );
    expect(
      await until(
        async () => (await prisma.outboxEvent.count({ where: { dispatchedAt: null } })) === 0,
      ),
    ).toBe(true);
    expect(added).toHaveLength(40);
    expect(new Set(added).size).toBe(40);
  });

  it("another worker recovers a dead worker's task at startup, and a live one's as soon as its heartbeat stops", async () => {
    const tasks = new TaskService(prisma);
    const running = async (heartbeatAgoMs: number) => {
      const { task } = await tasks.create({ type: 't', payload: {}, correlationId: randomUUID() });
      await prisma.outboxEvent.deleteMany();
      const at = new Date(Date.now() - heartbeatAgoMs);
      await prisma.task.update({
        where: { id: task.id },
        data: {
          status: 'RUNNING',
          attemptCount: 1,
          startedAt: at,
          heartbeatAt: at,
          workerId: 'dead-worker',
        },
      });
      return task.id;
    };
    const dead = await running(120_000);
    const dying = await running(0); // heartbeat now, then never again
    const reaper = new Reaper(
      prisma,
      tasks,
      { t: { run: async () => ({ status: 'succeeded' as const }) } },
      { staleMs: 1500 },
    );
    const t0 = Date.now();
    reaper.start();
    stops.push(() => reaper.stop());
    const status = async (id: string) =>
      (await prisma.task.findUniqueOrThrow({ where: { id } })).status;
    expect(await until(async () => (await status(dead)) === 'QUEUED', 1000)).toBe(true);
    expect(await status(dying)).toBe('RUNNING');
    expect(await until(async () => (await status(dying)) === 'QUEUED', 4000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3500); // its timer, not the one-minute reconciliation
  });
});
