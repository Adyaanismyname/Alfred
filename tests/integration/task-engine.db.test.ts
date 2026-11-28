import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import {
  backoffMs,
  canTransition,
  OutboxDispatcher,
  Reaper,
  TaskRunner,
  TaskService,
  type HandlerOutcome,
  type TaskHandler,
} from '@alfred/task-engine';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';

describe('state machine (pure)', () => {
  it('allows the lifecycle edges and refuses everything else', () => {
    expect(canTransition('CREATED', 'QUEUED')).toBe(true);
    expect(canTransition('QUEUED', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'WAITING_APPROVAL')).toBe(true);
    expect(canTransition('WAITING_APPROVAL', 'QUEUED')).toBe(true);
    expect(canTransition('RUNNING', 'RECONCILIATION_REQUIRED')).toBe(true);
    expect(canTransition('SUCCEEDED', 'QUEUED')).toBe(false); // terminal
    expect(canTransition('CANCELLED', 'RUNNING')).toBe(false); // terminal
    expect(canTransition('QUEUED', 'SUCCEEDED')).toBe(false); // must run first
    expect(canTransition('CREATED', 'RUNNING')).toBe(false);
  });
  it('backoff is exponential, jittered and bounded', () => {
    const half = () => 0; // minimum jitter => 50%
    expect(backoffMs(1, { baseMs: 1000, random: half })).toBe(500);
    expect(backoffMs(3, { baseMs: 1000, random: half })).toBe(2000);
    expect(backoffMs(30, { baseMs: 1000, maxMs: 60_000, random: () => 1 })).toBe(60_000);
  });
});

dbDescribe('task engine (real Postgres)', () => {
  const prisma: PrismaClient = testPrisma();
  let tasks: TaskService;
  beforeEach(async () => {
    await resetDb(prisma);
    tasks = new TaskService(prisma);
  });
  afterAll(() => prisma.$disconnect());

  const mk = (over: Partial<Parameters<TaskService['create']>[0]> = {}) =>
    tasks.create({ type: 't', payload: {}, correlationId: 'c', ...over });
  const status = async (id: string) =>
    (await prisma.task.findUniqueOrThrow({ where: { id } })).status;
  const runner = (handlers: Record<string, TaskHandler>, workerId = 'w1', extra = {}) =>
    new TaskRunner(prisma, tasks, handlers, {
      workerId,
      heartbeatMs: 20,
      backoff: { baseMs: 60_000 },
      ...extra,
    });
  const handler = (run: TaskHandler['run'], extra: Partial<TaskHandler> = {}): TaskHandler => ({
    run,
    ...extra,
  });
  const ok = async (): Promise<HandlerOutcome> => ({ status: 'succeeded' });

  describe('creation and the outbox', () => {
    it('commits the task and its outbox event together; idempotency key dedupes', async () => {
      const a = await mk({ idempotencyKey: 'k1' });
      const b = await mk({ idempotencyKey: 'k1' });
      expect(a.created).toBe(true);
      expect(b).toMatchObject({ created: false });
      expect(b.task.id).toBe(a.task.id);
      expect(await prisma.task.count()).toBe(1);
      expect(await prisma.outboxEvent.count()).toBe(1);
      expect(await status(a.task.id)).toBe('QUEUED');
    });

    it('a failed transaction leaves neither task nor outbox row', async () => {
      await expect(mk({ dependsOn: ['00000000-0000-0000-0000-000000000000'] })).rejects.toThrow(
        /dependency/,
      );
      expect(await prisma.task.count()).toBe(0);
      expect(await prisma.outboxEvent.count()).toBe(0);
    });

    it('delivers pending events; Redis being down keeps them pending with backoff, then delivers once', async () => {
      const { task } = await mk({ priority: 5 });
      const add = vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED redis'));
      const d = new OutboxDispatcher(prisma, { add } as never);

      const beforeTick = Date.now();
      expect(await d.tick()).toBe(0);
      let ev = await prisma.outboxEvent.findFirstOrThrow();
      expect(ev.dispatchedAt).toBeNull();
      expect(ev.attempts).toBe(1);
      expect(ev.lastError).toMatch(/ECONNREFUSED/);
      // backing off: scheduled ~1s after the failed attempt (asserted against the time BEFORE the attempt,
      // so a slow machine cannot make the test race the clock)
      expect(ev.availableAt.getTime()).toBeGreaterThanOrEqual(beforeTick + 900);
      expect(await d.tick()).toBe(0); // not due yet: nothing attempted
      expect(add).toHaveBeenCalledTimes(1);

      await prisma.outboxEvent.update({
        where: { id: ev.id },
        data: { availableAt: new Date(Date.now() - 1) },
      });
      expect(await d.tick()).toBe(1); // Redis is back
      ev = await prisma.outboxEvent.findFirstOrThrow();
      expect(ev.dispatchedAt).not.toBeNull();
      expect(add).toHaveBeenLastCalledWith(
        'task',
        { taskId: task.id },
        expect.objectContaining({ jobId: ev.id, priority: 995 }),
      );
      expect(await d.tick()).toBe(0); // never delivered twice
    });

    it('two dispatchers never deliver the same event (SKIP LOCKED)', async () => {
      for (let i = 0; i < 6; i++) await mk();
      const seen: string[] = [];
      const queue = {
        add: async (_n: string, _d: unknown, o: { jobId: string }) => void seen.push(o.jobId),
      };
      const [a, b] = await Promise.all([
        new OutboxDispatcher(prisma, queue as never, { batch: 6 }).tick(),
        new OutboxDispatcher(prisma, queue as never, { batch: 6 }).tick(),
      ]);
      expect(a + b).toBe(6);
      expect(new Set(seen).size).toBe(6);
    });
  });

  describe('runner', () => {
    it('only one of two concurrent workers claims a task', async () => {
      const { task } = await mk();
      let runs = 0;
      const h = { t: handler(async () => (runs++, { status: 'succeeded' as const })) };
      const results = await Promise.all([
        runner(h, 'w1').process(task.id),
        runner(h, 'w2').process(task.id),
      ]);
      expect(results.sort()).toEqual(['ran', 'skipped']);
      expect(runs).toBe(1);
      expect(await status(task.id)).toBe('SUCCEEDED');
    });

    it('records attempts and events, and a duplicate job for a finished task is a no-op', async () => {
      const { task } = await mk();
      const r = runner({ t: handler(ok) });
      await r.process(task.id);
      expect(await r.process(task.id)).toBe('skipped');
      const attempts = await prisma.taskAttempt.findMany({ where: { taskId: task.id } });
      expect(attempts).toMatchObject([{ number: 1, outcome: 'succeeded', workerId: 'w1' }]);
      const types = (
        await prisma.taskEvent.findMany({ where: { taskId: task.id }, orderBy: { id: 'asc' } })
      ).map((e) => e.type);
      expect(types).toEqual(['created', 'status.running', 'status.succeeded']);
    });

    it('retryable failures back off (not claimable until due) and stop at maxAttempts', async () => {
      const { task } = await mk({ maxAttempts: 2 });
      const r = runner({
        t: handler(async () => ({ status: 'failed', error: 'boom', retryable: true })),
      });
      await r.process(task.id);
      let t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
      expect(t.status).toBe('QUEUED');
      expect(t.availableAt.getTime()).toBeGreaterThan(Date.now() + 20_000); // 60s base, >=50% jitter
      expect(await r.process(task.id)).toBe('skipped'); // too early

      await prisma.task.update({
        where: { id: task.id },
        data: { availableAt: new Date(Date.now() - 1) },
      });
      await r.process(task.id);
      t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
      expect(t).toMatchObject({ status: 'FAILED', attemptCount: 2, lastError: 'boom' });
    });

    it('non-retryable failures fail immediately; unexpected handler exceptions are retried', async () => {
      const a = await mk();
      await runner({
        t: handler(async () => ({ status: 'failed', error: 'bad input', retryable: false })),
      }).process(a.task.id);
      expect(await status(a.task.id)).toBe('FAILED');
      const b = await mk();
      await runner({
        t: handler(async () => {
          throw new Error('kaboom');
        }),
      }).process(b.task.id);
      expect(await status(b.task.id)).toBe('QUEUED');
    });

    it('maps handler outcomes onto lifecycle states', async () => {
      const cases: Array<[HandlerOutcome, string]> = [
        [{ status: 'waiting_approval' }, 'WAITING_APPROVAL'],
        [{ status: 'waiting_auth', reason: 'LMS session expired' }, 'WAITING_AUTH'],
        [
          { status: 'reconciliation_required', reason: 'email may have been sent' },
          'RECONCILIATION_REQUIRED',
        ],
        [{ status: 'cancelled' }, 'CANCELLED'],
      ];
      for (const [outcome, expected] of cases) {
        const { task } = await mk();
        await runner({ t: handler(async () => outcome) }).process(task.id);
        expect(await status(task.id)).toBe(expected);
      }
    });

    it('unknown task types fail without crashing the worker', async () => {
      const { task } = await mk({ type: 'nobody.handles.this' });
      await runner({}).process(task.id);
      expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
        status: 'FAILED',
      });
    });

    it('timeout aborts the handler signal and marks TIMED_OUT', async () => {
      const { task } = await mk();
      let aborted = false;
      const h = handler(
        (ctx) =>
          new Promise((resolve) =>
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              resolve({ status: 'failed', error: 'aborted', retryable: true });
            }),
          ),
        { timeoutMs: 60 },
      );
      await runner({ t: h }).process(task.id);
      expect(aborted).toBe(true);
      expect(await status(task.id)).toBe('TIMED_OUT');
    });

    it('cancellation of a running task propagates to the handler through its signal', async () => {
      const { task } = await mk();
      let started!: () => void;
      const hasStarted = new Promise<void>((r) => (started = r));
      const h = handler(
        (ctx) =>
          new Promise((resolve) => {
            started();
            ctx.signal.addEventListener('abort', () => resolve({ status: 'cancelled' }));
          }),
      );
      const done = runner({ t: h }).process(task.id);
      await hasStarted;
      expect(await tasks.cancel(task.id)).toBe('requested');
      await done;
      expect(await status(task.id)).toBe('CANCELLED');
      expect(
        (await prisma.taskAttempt.findFirstOrThrow({ where: { taskId: task.id } })).outcome,
      ).toBe('cancelled');
    });

    it('cancelling a queued task is immediate and a later job for it is skipped', async () => {
      const { task } = await mk();
      expect(await tasks.cancel(task.id)).toBe('cancelled');
      expect(await runner({ t: handler(ok) }).process(task.id)).toBe('skipped');
      expect(await tasks.cancel(task.id)).toBe('noop');
    });

    it('a worker that lost its lease cannot overwrite the new owner state', async () => {
      const { task } = await mk();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = handler(async () => {
        await gate;
        return { status: 'succeeded' as const };
      });
      // beat slower than one reaper pass: at 20 ms a loaded machine landed a beat inside every pass
      const first = runner({ t: slow }, 'w-slow', { heartbeatMs: 500 }).process(task.id);
      // wait for the real condition (claimed), not a fixed delay: a loaded machine made 30 ms too short
      for (let i = 0; i < 200 && (await status(task.id)) !== 'RUNNING'; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(await status(task.id)).toBe('RUNNING');
      // the reaper decides w-slow is dead and gives the task back. The live worker's own heartbeat can land between
      // back-dating it and the reaper's check, so retry until the stale state is observed.
      const reaper = new Reaper(prisma, tasks, { t: slow }, { staleMs: 1000 });
      let requeued = 0;
      for (let i = 0; i < 20 && requeued === 0; i++) {
        await prisma.task.update({
          where: { id: task.id },
          data: { heartbeatAt: new Date(Date.now() - 3_600_000) },
        });
        requeued = (await reaper.recoverStale()).requeued;
      }
      expect(requeued).toBe(1);
      await new Promise((r) => setTimeout(r, 700)); // past one heartbeat: w-slow notices it lost the lease
      release();
      await first;
      expect(await status(task.id)).toBe('QUEUED'); // w-slow did not mark it SUCCEEDED
    });
  });

  describe('dependencies', () => {
    it('a dependent waits (CREATED), is released when its dependency succeeds, and priorities are stored', async () => {
      const a = await mk();
      const b = await mk({ dependsOn: [a.task.id], priority: 9 });
      expect(await status(b.task.id)).toBe('CREATED');
      expect(await prisma.outboxEvent.count()).toBe(1); // only A is deliverable
      await runner({ t: handler(ok) }).process(a.task.id);
      expect(await status(b.task.id)).toBe('QUEUED');
      expect(await prisma.outboxEvent.count()).toBe(2);
    });

    it('when a dependency fails or is cancelled, dependents are cancelled transitively', async () => {
      const a = await mk();
      const b = await mk({ dependsOn: [a.task.id] });
      const c = await mk({ dependsOn: [b.task.id] });
      await runner({
        t: handler(async () => ({ status: 'failed', error: 'x', retryable: false })),
      }).process(a.task.id);
      expect(await status(a.task.id)).toBe('FAILED');
      expect(await status(b.task.id)).toBe('CANCELLED');
      expect(await status(c.task.id)).toBe('CANCELLED');
      await expect(mk({ dependsOn: [a.task.id] })).rejects.toThrow(/failed or cancelled/);
    });

    it('waits for ALL dependencies', async () => {
      const a = await mk();
      const b = await mk();
      const c = await mk({ dependsOn: [a.task.id, b.task.id] });
      const r = runner({ t: handler(ok) });
      await r.process(a.task.id);
      expect(await status(c.task.id)).toBe('CREATED');
      await r.process(b.task.id);
      expect(await status(c.task.id)).toBe('QUEUED');
    });
  });

  describe('reaper', () => {
    const makeRunning = async (over: Record<string, unknown> = {}) => {
      const { task } = await mk();
      await prisma.task.update({
        where: { id: task.id },
        data: {
          status: 'RUNNING',
          workerId: 'dead',
          attemptCount: 1,
          startedAt: new Date(Date.now() - 600_000),
          heartbeatAt: new Date(Date.now() - 600_000),
          ...over,
        },
      });
      await prisma.taskAttempt.create({ data: { taskId: task.id, number: 1, workerId: 'dead' } });
      return task.id;
    };

    it('requeues a task whose worker stopped heartbeating, leaves healthy ones alone', async () => {
      const dead = await makeRunning();
      const alive = await makeRunning({ heartbeatAt: new Date() });
      const out = await new Reaper(prisma, tasks, {}, { staleMs: 30_000 }).recoverStale();
      expect(out).toEqual({ requeued: 1, reconcile: 0, failed: 0 });
      expect(await status(dead)).toBe('QUEUED');
      expect(await status(alive)).toBe('RUNNING');
      expect((await prisma.taskAttempt.findFirstOrThrow({ where: { taskId: dead } })).outcome).toBe(
        'stale',
      );
    });

    it('asks the handler: a possibly half-done side effect goes to RECONCILIATION_REQUIRED, not retry', async () => {
      const id = await makeRunning();
      const out = await new Reaper(
        prisma,
        tasks,
        { t: { run: ok, onStale: async () => 'reconcile' } },
        { staleMs: 30_000 },
      ).recoverStale();
      expect(out.reconcile).toBe(1);
      expect(await status(id)).toBe('RECONCILIATION_REQUIRED');
    });

    it('fails a stale task whose attempts are exhausted instead of looping forever', async () => {
      const id = await makeRunning({ attemptCount: 3, maxAttempts: 3 });
      expect((await new Reaper(prisma, tasks, {}, { staleMs: 30_000 }).recoverStale()).failed).toBe(
        1,
      );
      expect(await status(id)).toBe('FAILED');
    });

    it('re-publishes QUEUED tasks whose delivery was lost (e.g. Redis data wiped), once', async () => {
      const { task } = await mk();
      await prisma.outboxEvent.updateMany({ data: { dispatchedAt: new Date() } }); // "delivered", then Redis lost it
      await prisma.$executeRaw`UPDATE tasks SET "updatedAt" = now() - interval '1 hour', "availableAt" = now() - interval '1 hour' WHERE id = ${task.id}::uuid`;
      const reaper = new Reaper(prisma, tasks, {}, { lostQueuedMs: 60_000 });
      expect(await reaper.republishLost()).toBe(1);
      expect(await prisma.outboxEvent.count({ where: { dispatchedAt: null } })).toBe(1);
      expect(await reaper.republishLost()).toBe(0); // quiet period restarted, and a delivery is pending

      // a retry that is merely waiting out its backoff is NOT lost
      const waiting = await mk();
      await prisma.outboxEvent.updateMany({ data: { dispatchedAt: new Date() } });
      await prisma.$executeRaw`UPDATE tasks SET "updatedAt" = now() - interval '1 hour', "availableAt" = now() + interval '1 hour' WHERE id = ${waiting.task.id}::uuid`;
      expect(await reaper.republishLost()).toBe(0);
    });
  });
});
