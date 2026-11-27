import type { PrismaClient } from '@alfred/database';
import type { Logger } from '@alfred/observability';
import type { TaskHandler } from './runner.js';
import type { TaskService } from './task-service.js';

export interface ReaperOptions {
  /** A RUNNING task with no heartbeat for this long is presumed orphaned. */
  staleMs?: number;
  /** A QUEUED task untouched for this long is re-published (covers a wiped/lost Redis). */
  lostQueuedMs?: number;
  log?: Logger;
}

/** Periodic housekeeping. Every method is idempotent and safe to run on several workers at once. */
export class Reaper {
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tasks: TaskService,
    private readonly handlers: Record<string, TaskHandler>,
    private readonly o: ReaperOptions = {},
  ) {}

  /** Orphaned RUNNING tasks (worker crashed/partitioned). The handler decides whether re-running is safe. */
  async recoverStale(
    now = new Date(),
  ): Promise<{ requeued: number; reconcile: number; failed: number }> {
    const cutoff = new Date(now.getTime() - (this.o.staleMs ?? 60_000));
    const stale = await this.prisma.task.findMany({
      where: {
        status: 'RUNNING',
        OR: [{ heartbeatAt: { lt: cutoff } }, { heartbeatAt: null, startedAt: { lt: cutoff } }],
      },
    });
    const out = { requeued: 0, reconcile: 0, failed: 0 };
    for (const t of stale) {
      const verdict = (await this.handlers[t.type]?.onStale?.(t)) ?? 'requeue';
      const mine = { extraWhere: { heartbeatAt: t.heartbeatAt ?? null } }; // lose the race => someone else handled it
      await this.prisma.taskAttempt.updateMany({
        where: { taskId: t.id, number: t.attemptCount, finishedAt: null },
        data: { finishedAt: now, outcome: 'stale' },
      });
      if (verdict === 'reconcile') {
        if (
          await this.tasks.transition(
            t.id,
            ['RUNNING'],
            'RECONCILIATION_REQUIRED',
            { lastError: 'worker died during a side effect', workerId: null },
            mine,
          )
        )
          out.reconcile++;
      } else if (t.attemptCount >= t.maxAttempts) {
        if (
          await this.tasks.transition(
            t.id,
            ['RUNNING'],
            'FAILED',
            { finishedAt: now, lastError: 'worker lost; attempts exhausted' },
            mine,
          )
        )
          out.failed++;
      } else if (
        await this.tasks.requeue(t.id, ['RUNNING'], 0, 'worker lost (stale heartbeat)', mine)
      )
        out.requeued++;
      this.o.log?.warn({ taskId: t.id, verdict }, 'recovered stale task');
    }
    return out;
  }

  /** QUEUED tasks with no pending outbox row that have sat untouched: publish them again (claim dedupes). */
  async republishLost(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - (this.o.lostQueuedMs ?? 5 * 60_000));
    const lost = await this.prisma.$queryRaw<Array<{ id: string; priority: number }>>`
      SELECT t.id::text AS id, t.priority FROM tasks t
      WHERE t.status = 'QUEUED' AND t."availableAt" <= ${cutoff} AND t."updatedAt" <= ${cutoff}
        AND NOT EXISTS (
          SELECT 1 FROM outbox_events o WHERE o."dispatchedAt" IS NULL AND o.payload->>'taskId' = t.id::text)`;
    for (const t of lost) {
      await this.prisma.$transaction(async (tx) => {
        await tx.task.update({ where: { id: t.id }, data: { updatedAt: now } }); // restart the quiet period
        await this.tasks.enqueue(tx, t);
        await this.tasks.event(tx, t.id, 'republished', {
          reason: 'queued but no delivery pending',
        });
      });
    }
    return lost.length;
  }

  /** Housekeeping for durable single-use nonces and finished BullMQ-independent data. */
  async purgeNonces(now = new Date()): Promise<number> {
    return (await this.prisma.consumedNonce.deleteMany({ where: { expiresAt: { lt: now } } }))
      .count;
  }

  async tick() {
    await this.recoverStale();
    await this.republishLost();
    await this.purgeNonces();
  }

  start(everyMs = 15_000) {
    this.timer = setInterval(
      () =>
        void this.tick().catch((e) => this.o.log?.error({ err: String(e) }, 'reaper tick failed')),
      everyMs,
    );
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
