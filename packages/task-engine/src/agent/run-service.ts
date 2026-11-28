import { Prisma, type PrismaClient } from '@alfred/database';
import { appendMessage } from '@alfred/memory';
import type { ModelProfile } from '@alfred/llm-provider';
import type { TaskService } from '../task-service.js';

export const AGENT_RUN_TASK = 'agent.run';

/** The owner is waiting on these: they go ahead of briefings, syncs and other background work in the queue. */
export const INTERACTIVE_PRIORITY = 100;

export interface StartRun {
  message: string;
  origin: 'whatsapp' | 'api' | 'scheduler' | 'system';
  conversationId?: string;
  profile?: ModelProfile;
  correlationId?: string;
  priority?: number;
  /** e.g. WhatsApp message id: retries of the same request create one run. */
  idempotencyKey?: string;
}

export class RunService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tasks: TaskService,
  ) {}

  /**
   * One transaction: user message + run + task + outbox row. The HTTP caller gets ids back
   * immediately (202); no connection is held while the agent works.
   */
  async start(
    r: StartRun,
  ): Promise<{ runId: string; taskId: string; conversationId: string; created: boolean }> {
    if (r.idempotencyKey) {
      const existing = await this.prisma.agentRun.findUnique({
        where: { idempotencyKey: r.idempotencyKey },
        include: { task: true },
      });
      if (existing?.task)
        return {
          runId: existing.id,
          taskId: existing.task.id,
          conversationId: existing.conversationId ?? '',
          created: false,
        };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const convId =
          r.conversationId ??
          (
            await tx.conversation.findFirst({
              orderBy: { updatedAt: 'desc' },
              select: { id: true },
            })
          )?.id ??
          (await tx.conversation.create({ data: {} })).id;
        const conv = await tx.conversation.findFirst({
          where: { id: convId },
          select: { id: true },
        });
        if (!conv) throw new Error('conversation not found');

        const correlationId = r.correlationId ?? crypto.randomUUID();
        const run = await tx.agentRun.create({
          data: {
            correlationId,
            origin: r.origin,
            profile: r.profile ?? 'fast',
            status: 'QUEUED',
            conversationId: conv.id,
            idempotencyKey: r.idempotencyKey,
          },
        });
        await appendMessage(tx, conv.id, 'USER', r.message, run.id);
        const { task } = await this.tasks.create(
          {
            type: AGENT_RUN_TASK,
            payload: { runId: run.id, profile: run.profile },
            correlationId,
            priority:
              r.priority ??
              (r.origin === 'whatsapp' || r.origin === 'api' ? INTERACTIVE_PRIORITY : 0),
            runId: run.id,
            maxAttempts: 3,
          },
          tx,
        );
        return { runId: run.id, taskId: task.id, conversationId: conv.id, created: true };
      });
    } catch (e) {
      // Two concurrent requests with the same idempotency key: the loser returns the winner's run.
      if (
        r.idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const existing = await this.prisma.agentRun.findUniqueOrThrow({
          where: { idempotencyKey: r.idempotencyKey },
          include: { task: true },
        });
        return {
          runId: existing.id,
          taskId: existing.task!.id,
          conversationId: existing.conversationId ?? '',
          created: false,
        };
      }
      throw e;
    }
  }

  /**
   * Resolve a side-effecting call whose outcome was unknown (crash/timeout). A human checked the
   * real system and says whether it happened. The model then sees a definite result and continues.
   */
  async reconcile(
    taskId: string,
    toolCallId: string,
    resolution: 'performed' | 'not_performed',
    note?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const task = await tx.task.findUnique({ where: { id: taskId } });
      if (!task || task.status !== 'RECONCILIATION_REQUIRED' || !task.runId) return false;
      const call = await tx.toolCall.findUnique({
        where: { runId_providerCallId: { runId: task.runId, providerCallId: toolCallId } },
      });
      if (!call || (call.status !== 'UNKNOWN_OUTCOME' && call.status !== 'RUNNING')) return false;

      const content = JSON.stringify({
        source: 'tool',
        tool: call.tool,
        untrusted: true,
        outcome: resolution === 'performed' ? 'ok' : 'tool_error',
        result: { reconciled: true, resolution, note: note?.slice(0, 500) },
      });
      const existing = await tx.runMessage.findFirst({
        where: { runId: task.runId, role: 'tool', toolCallId },
      });
      if (existing)
        await tx.runMessage.update({
          where: { runId_seq: { runId: task.runId, seq: existing.seq } },
          data: { content },
        });
      else {
        const last = await tx.runMessage.findFirst({
          where: { runId: task.runId },
          orderBy: { seq: 'desc' },
          select: { seq: true },
        });
        await tx.runMessage.create({
          data: {
            runId: task.runId,
            seq: (last?.seq ?? -1) + 1,
            role: 'tool',
            toolCallId,
            content,
          },
        });
      }
      await tx.toolCall.update({
        where: { id: call.id },
        data: {
          status: resolution === 'performed' ? 'SUCCEEDED' : 'FAILED',
          outcome: `reconciled_${resolution}`,
          completedAt: new Date(),
        },
      });
      await this.tasks.event(tx, task.id, 'reconciled', { toolCallId, resolution });

      const remaining = await tx.toolCall.count({
        where: {
          runId: task.runId,
          status: { in: ['UNKNOWN_OUTCOME', 'RUNNING'] },
          sideEffect: true,
        },
      });
      if (remaining === 0)
        await this.tasks.requeue(task.id, ['RECONCILIATION_REQUIRED'], 0, undefined, { tx });
      return true;
    });
  }
}
