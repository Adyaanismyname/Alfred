import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import {
  CODING_TASK,
  createTaskQueue,
  OutboxDispatcher,
  redisConnectionFromUrl,
  startTaskWorker,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { redisDescribe, resetDb, TEST_REDIS_URL, testPrisma } from '../helpers/db.js';

redisDescribe('coding turns run on their own queue (real Redis + Postgres)', () => {
  const prisma: PrismaClient = testPrisma();
  const tasks = new TaskService(prisma);
  beforeEach(() => resetDb(prisma));
  afterAll(() => prisma.$disconnect());

  const until = async (fn: () => Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timed out');
  };

  /** Seconds from creation to finish of `n` chat-like tasks (each ~30 ms of work), sent one after another. */
  const chatLatencies = async (n: number) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = Date.now();
      const { task } = await tasks.create({ type: 'chat', payload: {}, correlationId: 'c' });
      await until(
        async () =>
          (await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status === 'SUCCEEDED',
      );
      out.push(Date.now() - t0);
    }
    return out.sort((a, b) => a - b);
  };

  it('a long coding turn holds only the coding slot: chat tasks keep their latency', async () => {
    const conn = redisConnectionFromUrl(TEST_REDIS_URL!);
    const main = createTaskQueue(conn, `t-main-${randomUUID()}`);
    const coding = createTaskQueue(conn, `t-coding-${randomUUID()}`);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let codingStarted = false;
    const runner = new TaskRunner(
      prisma,
      tasks,
      {
        chat: {
          run: async () => (await new Promise((r) => setTimeout(r, 30)), { status: 'succeeded' }),
        },
        [CODING_TASK]: {
          run: async () => ((codingStarted = true), await hold, { status: 'succeeded' }),
        },
      },
      { workerId: 'w' },
    );
    // the production shape: one chat worker slot (the smallest WORKER_CONCURRENCY), one coding slot
    const chatWorker = startTaskWorker(conn, runner, { queueName: main.name, concurrency: 1 });
    const codingWorker = startTaskWorker(conn, runner, { queueName: coding.name, concurrency: 1 });
    const dispatcher = new OutboxDispatcher(prisma, main, { queues: { 'alfred-coding': coding } });
    dispatcher.start();
    const wake = setInterval(() => dispatcher.wake(), 5); // test only: stands in for the NOTIFY wake-up
    try {
      const idle = await chatLatencies(10);
      const { task: long } = await tasks.create({
        type: CODING_TASK,
        payload: {},
        correlationId: 'c',
      });
      await until(async () => codingStarted);
      const busy = await chatLatencies(10);
      // the coding turn is still running the whole time
      expect((await prisma.task.findUniqueOrThrow({ where: { id: long.id } })).status).toBe(
        'RUNNING',
      );
      const p = (xs: number[], q: number) =>
        xs[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;
      console.log(
        `chat task latency, ms: idle p50 ${p(idle, 0.5)} p95 ${p(idle, 0.95)} | during a coding turn p50 ${p(busy, 0.5)} p95 ${p(busy, 0.95)}`,
      );
      expect(p(busy, 0.95)).toBeLessThan(p(idle, 0.95) + 250);
      release();
      await until(
        async () =>
          (await prisma.task.findUniqueOrThrow({ where: { id: long.id } })).status === 'SUCCEEDED',
      );
    } finally {
      clearInterval(wake);
      release();
      dispatcher.stop();
      await Promise.all([chatWorker.close(), codingWorker.close()]);
      await Promise.all([main.obliterate({ force: true }), coding.obliterate({ force: true })]);
      await Promise.all([main.close(), coding.close()]);
    }
  });
});
