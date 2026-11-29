import type { Prisma } from '@alfred/database';
import { type PrismaClient, type RunStatus, type Task, type TaskStatus } from '@alfred/database';
import { canTransition, InvalidTransitionError, TERMINAL_FAILURE } from './state-machine.js';

export type Tx = Prisma.TransactionClient;

export interface NewTask {
  type: string;
  payload: Prisma.InputJsonValue;
  correlationId: string;
  priority?: number;
  maxAttempts?: number;
  /** Same key => same task (safe to retry creation, e.g. after a webhook redelivery). */
  idempotencyKey?: string;
  dependsOn?: string[];
  runId?: string;
}

export const ENQUEUE_EVENT = 'task.enqueue';
/** One turn of delegated coding work (docs/CODING.md). Runs for minutes, so it has its own queue and worker slot. */
export const CODING_TASK = 'coding.run';
export const CODING_QUEUE = 'alfred-coding';
/** Task types that run on a queue of their own, so long work never takes a slot from chat replies. */
export const QUEUE_BY_TYPE: Record<string, string> = { [CODING_TASK]: CODING_QUEUE };

/** Writes state changes, task events and outbox rows. All queue delivery goes through the outbox. */
export class TaskService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Creates a task (QUEUED if its dependencies are done, otherwise CREATED) atomically with its outbox event. */
  async create(t: NewTask, tx?: Tx): Promise<{ task: Task; created: boolean }> {
    if (!tx) return this.prisma.$transaction((inner) => this.create(t, inner));
    if (t.idempotencyKey) {
      const existing = await tx.task.findUnique({ where: { idempotencyKey: t.idempotencyKey } });
      if (existing) return { task: existing, created: false };
    }
    const deps = t.dependsOn?.length
      ? await tx.task.findMany({
          where: { id: { in: t.dependsOn } },
          select: { id: true, status: true },
        })
      : [];
    if (deps.length !== (t.dependsOn?.length ?? 0)) throw new Error('unknown task dependency');
    if (deps.some((d) => TERMINAL_FAILURE.includes(d.status)))
      throw new Error('cannot depend on a failed or cancelled task');
    const ready = deps.every((d) => d.status === 'SUCCEEDED');

    const task = await tx.task.create({
      data: {
        type: t.type,
        payload: t.payload,
        correlationId: t.correlationId,
        priority: t.priority ?? 0,
        maxAttempts: t.maxAttempts ?? 3,
        idempotencyKey: t.idempotencyKey,
        runId: t.runId,
        status: ready ? 'QUEUED' : 'CREATED',
        dependsOn: { create: deps.map((d) => ({ dependsOnId: d.id })) },
      },
    });
    await this.event(tx, task.id, 'created', { type: t.type, queued: ready });
    if (ready) await this.enqueue(tx, task);
    return { task, created: true };
  }

  /**
   * Guarded transition: succeeds only if the task is currently in one of `from` (and `extraWhere`
   * holds). Returns false when someone else got there first, which callers must treat as "skip".
   */
  async transition(
    taskId: string,
    from: TaskStatus[],
    to: TaskStatus,
    patch: Prisma.TaskUpdateManyMutationInput = {},
    opts: { tx?: Tx; extraWhere?: Prisma.TaskWhereInput; event?: Record<string, unknown> } = {},
  ): Promise<boolean> {
    for (const f of from) if (!canTransition(f, to)) throw new InvalidTransitionError(f, to);
    const run = async (tx: Tx) => {
      const r = await tx.task.updateMany({
        where: { id: taskId, status: { in: from }, ...opts.extraWhere },
        data: { ...patch, status: to },
      });
      if (r.count !== 1) return false;
      await this.event(tx, taskId, `status.${to.toLowerCase()}`, opts.event);
      if (to === 'QUEUED') {
        const t = await tx.task.findUniqueOrThrow({ where: { id: taskId } });
        await this.enqueue(tx, t, t.availableAt);
      }
      if (to === 'SUCCEEDED') await this.releaseDependents(tx, taskId);
      if (TERMINAL_FAILURE.includes(to)) await this.cancelDependents(tx, taskId);
      await this.endRun(tx, taskId, to);
      return true;
    };
    return opts.tx ? run(opts.tx) : this.prisma.$transaction(run);
  }

  /**
   * A task that gives up (retries exhausted, timeout, dead worker) must end its agent run too: the owner only hears
   * about runs that ended. A run its handler already ended is left alone.
   */
  private async endRun(tx: Tx, taskId: string, to: TaskStatus) {
    if (to !== 'FAILED' && to !== 'TIMED_OUT' && to !== 'RECONCILIATION_REQUIRED') return;
    const open: RunStatus[] = ['CREATED', 'QUEUED', 'RUNNING'];
    // on a timeout the aborted handler has already written CANCELLED
    if (to === 'TIMED_OUT') open.push('CANCELLED');
    const where = { task: { is: { id: taskId } }, status: { in: open } };
    if (to === 'RECONCILIATION_REQUIRED') {
      await tx.agentRun.updateMany({ where, data: { status: to } });
      return;
    }
    await tx.agentRun.updateMany({
      where: to === 'TIMED_OUT' ? where : { ...where, failureReason: null },
      data: { failureReason: to === 'TIMED_OUT' ? 'timeout' : 'internal_error' },
    });
    await tx.agentRun.updateMany({ where, data: { status: 'FAILED', finishedAt: new Date() } });
  }

  /** Return a task to the queue, optionally not before `delayMs` from now (retry backoff). */
  requeue(
    taskId: string,
    from: TaskStatus[],
    delayMs = 0,
    reason?: string,
    opts: { tx?: Tx; extraWhere?: Prisma.TaskWhereInput } = {},
  ) {
    return this.transition(
      taskId,
      from,
      'QUEUED',
      {
        availableAt: new Date(Date.now() + delayMs),
        workerId: null,
        heartbeatAt: null,
        lastError: reason ?? null,
      },
      { ...opts, event: { delayMs, reason } },
    );
  }

  /**
   * Cancel: queued/waiting tasks are cancelled immediately; a running task is asked to stop and
   * its runner aborts the handler (subprocesses/browsers follow the AbortSignal).
   */
  async cancel(taskId: string): Promise<'cancelled' | 'requested' | 'noop'> {
    const ok = await this.transition(
      taskId,
      ['CREATED', 'QUEUED', 'WAITING_APPROVAL', 'WAITING_AUTH', 'RECONCILIATION_REQUIRED'],
      'CANCELLED',
      { finishedAt: new Date() },
    );
    if (ok) return 'cancelled';
    const r = await this.prisma.task.updateMany({
      where: { id: taskId, status: 'RUNNING', cancelRequestedAt: null },
      data: { cancelRequestedAt: new Date() },
    });
    if (r.count === 1) {
      await this.event(this.prisma, taskId, 'cancel.requested');
      return 'requested';
    }
    return 'noop';
  }

  async event(db: Tx | PrismaClient, taskId: string, type: string, data?: Record<string, unknown>) {
    await db.taskEvent.create({
      data: { taskId, type, data: (data ?? undefined) as Prisma.InputJsonValue | undefined },
    });
  }

  async enqueue(tx: Tx, task: Pick<Task, 'id' | 'priority' | 'type'>, availableAt = new Date()) {
    const queue = QUEUE_BY_TYPE[task.type];
    await tx.outboxEvent.create({
      data: {
        type: ENQUEUE_EVENT,
        payload: { taskId: task.id, priority: task.priority, ...(queue ? { queue } : {}) },
        availableAt,
      },
    });
  }

  private async releaseDependents(tx: Tx, doneId: string) {
    const waiting = await tx.task.findMany({
      where: { status: 'CREATED', dependsOn: { some: { dependsOnId: doneId } } },
      include: { dependsOn: { include: { dependsOn: { select: { status: true } } } } },
    });
    for (const t of waiting) {
      if (!t.dependsOn.every((d) => d.dependsOn.status === 'SUCCEEDED')) continue;
      const r = await tx.task.updateMany({
        where: { id: t.id, status: 'CREATED' },
        data: { status: 'QUEUED' },
      });
      if (r.count === 1) {
        await this.event(tx, t.id, 'status.queued', { reason: 'dependencies satisfied' });
        await this.enqueue(tx, t);
      }
    }
  }

  private async cancelDependents(tx: Tx, failedId: string) {
    const dependents = await tx.task.findMany({
      where: { status: 'CREATED', dependsOn: { some: { dependsOnId: failedId } } },
      select: { id: true },
    });
    for (const d of dependents) {
      const r = await tx.task.updateMany({
        where: { id: d.id, status: 'CREATED' },
        data: {
          status: 'CANCELLED',
          finishedAt: new Date(),
          lastError: 'dependency did not succeed',
        },
      });
      if (r.count === 1) {
        await this.event(tx, d.id, 'status.cancelled', { reason: 'dependency did not succeed' });
        await this.cancelDependents(tx, d.id);
      }
    }
  }
}
