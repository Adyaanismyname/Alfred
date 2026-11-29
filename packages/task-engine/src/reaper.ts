import { earliest, wakeable, type PrismaClient, type Wakeable } from '@alfred/database';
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

/**
 * Crash recovery. A dead worker cannot announce its death, so this is the one place where silence (a missing
 * heartbeat) is the signal. Still no fixed interval: it sleeps until the earliest moment something could have gone
 * stale, and is woken when work is queued. Idle system = no queries. Every method is idempotent.
 */
export class Reaper {
  private w: Wakeable | undefined;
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
    const lost = await this.prisma.$queryRaw<Array<{ id: string; priority: number; type: string }>>`
      SELECT t.id::text AS id, t.priority, t.type FROM tasks t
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

  /** The earliest moment a running task could go stale, a queued one count as lost, or a nonce expire. */
  async nextDueAt(): Promise<Date | null> {
    const staleMs = this.o.staleMs ?? 60_000;
    const lostMs = this.o.lostQueuedMs ?? 5 * 60_000;
    const [running, queued, nonce] = await Promise.all([
      this.prisma.task.findMany({
        where: { status: 'RUNNING' },
        select: { heartbeatAt: true, startedAt: true },
      }),
      this.prisma.task.findFirst({
        where: { status: 'QUEUED' },
        orderBy: { updatedAt: 'asc' },
        select: { updatedAt: true, availableAt: true },
      }),
      this.prisma.consumedNonce.findFirst({
        orderBy: { expiresAt: 'asc' },
        select: { expiresAt: true },
      }),
    ]);
    const beat = running
      .map((t) => (t.heartbeatAt ?? t.startedAt)?.getTime())
      .filter((x): x is number => x !== undefined);
    return earliest(
      beat.length ? new Date(Math.min(...beat) + staleMs + 1) : null,
      queued
        ? new Date(Math.max(queued.updatedAt.getTime(), queued.availableAt.getTime()) + lostMs + 1)
        : null,
      nonce ? new Date(nonce.expiresAt.getTime() + 1) : null,
    );
  }

  /** Work was queued (NOTIFY `alfred_outbox`): re-arm for it. */
  wake() {
    this.w?.wake();
  }

  start() {
    this.w = wakeable(
      async () => (await this.tick(), this.nextDueAt()),
      (e) => this.o.log?.error({ err: String(e) }, 'reaper tick failed'),
    );
    this.w.wake();
  }

  stop() {
    this.w?.stop();
  }
}
