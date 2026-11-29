import { Queue } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';
import { wakeable, type PrismaClient, type Wakeable } from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { ENQUEUE_EVENT } from './task-service.js';

export const TASK_QUEUE = 'alfred-tasks';

export function redisConnectionFromUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: u.password ? decodeURIComponent(u.password) : undefined,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    maxRetriesPerRequest: null, // required by BullMQ workers
  };
}

export function createTaskQueue(connection: ConnectionOptions, name = TASK_QUEUE): Queue {
  return new Queue(name, {
    connection,
    defaultJobOptions: {
      attempts: 1, // retries are decided by the DB state machine, never by BullMQ
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 24 * 3600 },
    },
  });
}

/**
 * Delivers outbox rows to BullMQ. The DB write and the outbox row commit together, so a task can
 * never be "created but never queued". If Redis is down, rows simply stay pending and are
 * retried with backoff; if the process dies after queue.add, the same job id makes the retry a no-op.
 */
export class OutboxDispatcher {
  private w: Wakeable | undefined;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: Pick<Queue, 'add'>,
    private readonly o: {
      /** Further queues by name (see QUEUE_BY_TYPE). A row for a queue not given here goes to `queue`. */
      queues?: Record<string, Pick<Queue, 'add'>>;
      batch?: number;
      addTimeoutMs?: number;
      log?: Logger;
    } = {},
  ) {}

  /** One delivery pass. Returns how many events were delivered. */
  async tick(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          type: string;
          payload: { taskId: string; priority?: number; queue?: string };
          attempts: number;
        }>
      >`
        SELECT id::text AS id, type, payload, attempts FROM outbox_events
        WHERE "dispatchedAt" IS NULL AND "availableAt" <= now()
        ORDER BY "createdAt" LIMIT ${this.o.batch ?? 50}
        FOR UPDATE SKIP LOCKED`;
      let delivered = 0;
      for (const r of rows) {
        try {
          if (r.type !== ENQUEUE_EVENT) throw new Error(`unknown outbox event type ${r.type}`);
          // A dead Redis can make `add` hang; never sit on row locks waiting for it.
          await withTimeout(
            (this.o.queues?.[r.payload.queue ?? ''] ?? this.queue).add(
              'task',
              { taskId: r.payload.taskId },
              {
                jobId: r.id,
                priority: Math.max(1, 1000 - (r.payload.priority ?? 0)), // BullMQ: 1 = highest
              },
            ),
            this.o.addTimeoutMs ?? 5000,
          );
          await tx.outboxEvent.update({
            where: { id: r.id },
            data: { dispatchedAt: new Date(), attempts: { increment: 1 } },
          });
          delivered++;
        } catch (e) {
          const delay = Math.min(60_000, 1000 * 2 ** Math.min(r.attempts, 6));
          await tx.outboxEvent.update({
            where: { id: r.id },
            data: {
              attempts: { increment: 1 },
              lastError: String(e).slice(0, 300),
              availableAt: new Date(Date.now() + delay),
            },
          });
          this.o.log?.warn(
            { outboxId: r.id, attempts: r.attempts + 1 },
            'outbox delivery failed; will retry',
          );
        }
      }
      return delivered;
    });
  }

  /** When the next undelivered row becomes available (a retry backoff), or null when there is none. */
  async nextDueAt(): Promise<Date | null> {
    const r = await this.prisma.outboxEvent.findFirst({
      where: { dispatchedAt: null },
      orderBy: { availableAt: 'asc' },
      select: { availableAt: true },
    });
    return r?.availableAt ?? null;
  }

  /** Deliver now (a NOTIFY said a row was committed). */
  wake(): void {
    this.w?.wake();
  }

  /** No polling: runs on wake() and at the next retry time only. */
  start() {
    this.w = wakeable(
      async () => {
        while ((await this.tick()) >= (this.o.batch ?? 50));
        return this.nextDueAt();
      },
      (e) => this.o.log?.error({ err: String(e) }, 'outbox tick failed'),
    );
    this.w.wake();
  }

  stop() {
    this.w?.stop();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`queue did not respond within ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
