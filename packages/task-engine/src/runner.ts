import { Worker, type ConnectionOptions } from 'bullmq';
import type { Prisma, PrismaClient, Task } from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { TASK_QUEUE } from './outbox.js';
import { backoffMs } from './state-machine.js';
import type { TaskService } from './task-service.js';

export type HandlerOutcome =
  | { status: 'succeeded'; result?: Prisma.InputJsonValue }
  | { status: 'waiting_approval' }
  | { status: 'waiting_auth'; reason: string }
  | { status: 'cancelled' }
  | { status: 'reconciliation_required'; reason: string }
  | { status: 'failed'; error: string; retryable: boolean };

export interface TaskContext {
  task: Task;
  /** 1-based attempt number. */
  attempt: number;
  /** Aborted on cancellation request, timeout, or loss of the task lease. Propagate it to subprocesses. */
  signal: AbortSignal;
  event(type: string, data?: Record<string, unknown>): Promise<void>;
}

export interface TaskHandler {
  /** Hard limit for one attempt. Exceeding it aborts the signal and marks the task TIMED_OUT. */
  timeoutMs?: number;
  run(ctx: TaskContext): Promise<HandlerOutcome>;
  /**
   * The worker died mid-task. Decide whether re-running is safe. Default: 'requeue'.
   * Return 'reconcile' when an external side effect may be half-done.
   */
  onStale?(task: Task): Promise<'requeue' | 'reconcile'>;
}

export interface RunnerOptions {
  workerId: string;
  heartbeatMs?: number;
  log?: Logger;
  backoff?: { baseMs?: number; maxMs?: number };
}

export class TaskRunner {
  private readonly heartbeatMs: number;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tasks: TaskService,
    private readonly handlers: Record<string, TaskHandler>,
    private readonly o: RunnerOptions,
  ) {
    this.heartbeatMs = o.heartbeatMs ?? 10_000;
  }

  handlerFor(type: string) {
    return this.handlers[type];
  }

  /** Process one task id. Safe to call any number of times for the same id (duplicate jobs are no-ops). */
  async process(taskId: string): Promise<'ran' | 'skipped'> {
    const claimed = await this.prisma.task.updateMany({
      where: { id: taskId, status: 'QUEUED', availableAt: { lte: new Date() } },
      data: {
        status: 'RUNNING',
        workerId: this.o.workerId,
        attemptCount: { increment: 1 },
        heartbeatAt: new Date(),
        startedAt: new Date(),
      },
    });
    if (claimed.count !== 1) return 'skipped'; // cancelled, already running elsewhere, or not yet due

    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    await this.prisma.taskAttempt.create({
      data: { taskId, number: task.attemptCount, workerId: this.o.workerId },
    });
    await this.tasks.event(this.prisma, taskId, 'status.running', {
      attempt: task.attemptCount,
      worker: this.o.workerId,
    });

    const handler = this.handlers[task.type];
    const abort = new AbortController();
    let abortReason: 'cancel' | 'timeout' | 'lost' | undefined;
    const stop = (r: typeof abortReason) => {
      abortReason ??= r;
      abort.abort(r);
    };

    const hb = setInterval(() => {
      void this.beat(
        taskId,
        () => stop('lost'),
        () => stop('cancel'),
      );
    }, this.heartbeatMs);
    const timer = handler?.timeoutMs
      ? setTimeout(() => stop('timeout'), handler.timeoutMs)
      : undefined;

    let outcome: HandlerOutcome;
    try {
      if (!handler)
        outcome = {
          status: 'failed',
          error: `no handler registered for "${task.type}"`,
          retryable: false,
        };
      else
        outcome = await handler.run({
          task,
          attempt: task.attemptCount,
          signal: abort.signal,
          event: (type, data) => this.tasks.event(this.prisma, taskId, type, data),
        });
    } catch (e) {
      this.o.log?.error(
        { taskId, err: e instanceof Error ? e.message : String(e) },
        'task handler threw',
      );
      outcome = { status: 'failed', error: 'handler error', retryable: true };
    } finally {
      clearInterval(hb);
      if (timer) clearTimeout(timer);
    }

    if (abortReason === 'lost') return 'ran'; // someone else owns it now; do not touch state
    await this.finish(task, outcome, abortReason);
    return 'ran';
  }

  private async beat(taskId: string, onLost: () => void, onCancel: () => void) {
    try {
      const r = await this.prisma.task.updateMany({
        where: { id: taskId, status: 'RUNNING', workerId: this.o.workerId },
        data: { heartbeatAt: new Date() },
      });
      if (r.count !== 1) return onLost();
      const t = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { cancelRequestedAt: true },
      });
      if (t?.cancelRequestedAt) onCancel();
    } catch {
      /* DB blip: the next beat retries; staleness is judged by the reaper, not here */
    }
  }

  private async finish(task: Task, outcome: HandlerOutcome, abortReason?: 'cancel' | 'timeout') {
    const mine = { extraWhere: { workerId: this.o.workerId } };
    const now = new Date();
    const closeAttempt = (result: string, error?: string) =>
      this.prisma.taskAttempt.updateMany({
        where: { taskId: task.id, number: task.attemptCount },
        data: { finishedAt: now, outcome: result, error: error?.slice(0, 500) },
      });

    if (abortReason === 'cancel' && outcome.status !== 'succeeded')
      outcome = { status: 'cancelled' };
    if (abortReason === 'timeout' && outcome.status !== 'succeeded') {
      await closeAttempt('timed_out');
      await this.tasks.transition(
        task.id,
        ['RUNNING'],
        'TIMED_OUT',
        { finishedAt: now, lastError: 'timed out' },
        mine,
      );
      return;
    }

    switch (outcome.status) {
      case 'succeeded':
        await closeAttempt('succeeded');
        await this.tasks.transition(
          task.id,
          ['RUNNING'],
          'SUCCEEDED',
          { finishedAt: now, result: outcome.result, lastError: null },
          mine,
        );
        return;
      case 'waiting_approval':
        await closeAttempt('waiting_approval');
        await this.tasks.transition(
          task.id,
          ['RUNNING'],
          'WAITING_APPROVAL',
          { workerId: null, heartbeatAt: null },
          mine,
        );
        return;
      case 'waiting_auth':
        await closeAttempt('waiting_auth', outcome.reason);
        await this.tasks.transition(
          task.id,
          ['RUNNING'],
          'WAITING_AUTH',
          { workerId: null, heartbeatAt: null, lastError: outcome.reason },
          mine,
        );
        return;
      case 'cancelled':
        await closeAttempt('cancelled');
        await this.tasks.transition(task.id, ['RUNNING'], 'CANCELLED', { finishedAt: now }, mine);
        return;
      case 'reconciliation_required':
        await closeAttempt('reconciliation_required', outcome.reason);
        await this.tasks.transition(
          task.id,
          ['RUNNING'],
          'RECONCILIATION_REQUIRED',
          { lastError: outcome.reason, workerId: null, heartbeatAt: null },
          mine,
        );
        return;
      case 'failed': {
        await closeAttempt('failed', outcome.error);
        if (outcome.retryable && task.attemptCount < task.maxAttempts) {
          const delay = backoffMs(task.attemptCount, this.o.backoff);
          await this.tasks.requeue(task.id, ['RUNNING'], delay, outcome.error);
        } else {
          await this.tasks.transition(
            task.id,
            ['RUNNING'],
            'FAILED',
            { finishedAt: now, lastError: outcome.error.slice(0, 500) },
            mine,
          );
        }
        return;
      }
    }
  }
}

/** BullMQ consumer: one job = one task id; all state lives in Postgres. */
export function startTaskWorker(
  connection: ConnectionOptions,
  runner: TaskRunner,
  o: { concurrency?: number; log?: Logger; queueName?: string } = {},
) {
  const worker = new Worker(
    o.queueName ?? TASK_QUEUE,
    async (job) => void (await runner.process((job.data as { taskId: string }).taskId)),
    {
      connection,
      concurrency: o.concurrency ?? 2,
      lockDuration: 60_000,
    },
  );
  worker.on('error', (e) => o.log?.error({ err: String(e) }, 'queue worker error'));
  return worker;
}
