import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import {
  createTaskQueue,
  OutboxDispatcher,
  redisConnectionFromUrl,
  startTaskWorker,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { redisDescribe, resetDb, TEST_REDIS_URL, testPrisma } from '../helpers/db.js';

redisDescribe('BullMQ delivery (real Redis + Postgres)', () => {
  const prisma: PrismaClient = testPrisma();
  let userId = '';
  let tasks: TaskService;
  beforeEach(async () => {
    userId = (await resetDb(prisma)).id;
    tasks = new TaskService(prisma);
  });
  afterAll(() => prisma.$disconnect());

  const until = async (fn: () => Promise<boolean>, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  it('outbox -> queue -> worker -> handler: a task created in Postgres runs exactly once', async () => {
    const name = `alfred-test-${randomUUID()}`;
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const queue = createTaskQueue(conn, name);
    let runs = 0;
    const runner = new TaskRunner(
      prisma,
      tasks,
      {
        t: { run: async () => (runs++, { status: 'succeeded' as const }) },
      },
      { workerId: 'bull-w' },
    );
    const worker = startTaskWorker(conn, runner, { queueName: name });
    const dispatcher = new OutboxDispatcher(prisma, queue, { pollMs: 50 });
    try {
      const { task } = await tasks.create({ userId, type: 't', payload: {}, correlationId: 'c' });
      dispatcher.start();
      expect(
        await until(
          async () =>
            (await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status ===
            'SUCCEEDED',
        ),
      ).toBe(true);
      expect(runs).toBe(1);
      expect((await prisma.outboxEvent.findFirstOrThrow()).dispatchedAt).not.toBeNull();

      // the same outbox event delivered again (crash between queue.add and the DB update) is deduped by jobId
      const ev = await prisma.outboxEvent.findFirstOrThrow();
      await queue.add('task', { taskId: task.id }, { jobId: ev.id });
      await new Promise((r) => setTimeout(r, 300));
      expect(runs).toBe(1);
    } finally {
      dispatcher.stop();
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });

  it('priority: higher-priority tasks are claimed first', async () => {
    const name = `alfred-test-${randomUUID()}`;
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const queue = createTaskQueue(conn, name);
    const order: string[] = [];
    const runner = new TaskRunner(
      prisma,
      tasks,
      {
        t: {
          run: async (ctx) => (
            order.push((ctx.task.payload as { n: string }).n),
            { status: 'succeeded' as const }
          ),
        },
      },
      { workerId: 'bull-w' },
    );
    try {
      await tasks.create({
        userId,
        type: 't',
        payload: { n: 'low' },
        correlationId: 'c',
        priority: 0,
      });
      await tasks.create({
        userId,
        type: 't',
        payload: { n: 'high' },
        correlationId: 'c',
        priority: 50,
      });
      await new OutboxDispatcher(prisma, queue).tick(); // enqueue both while no worker is running
      const worker = startTaskWorker(conn, runner, { queueName: name, concurrency: 1 });
      expect(await until(async () => order.length === 2)).toBe(true);
      await worker.close();
      expect(order).toEqual(['high', 'low']);
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });

  it('an unreachable Redis does not wedge the dispatcher: the add times out and the event stays pending', async () => {
    const dead = createTaskQueue(
      {
        host: '127.0.0.1',
        port: 1,
        maxRetriesPerRequest: null,
        retryStrategy: () => null,
      } as never,
      `alfred-test-${randomUUID()}`,
    );
    await tasks.create({ userId, type: 't', payload: {}, correlationId: 'c' });
    const started = Date.now();
    const delivered = await new OutboxDispatcher(prisma, dead, { addTimeoutMs: 300 }).tick();
    expect(delivered).toBe(0);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await prisma.outboxEvent.count({ where: { dispatchedAt: null } })).toBe(1);
    await dead.close().catch(() => undefined);
  });
});
