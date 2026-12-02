import type { PendingApproval } from '@alfred/agent-core';
import type { ApprovalGrant } from '@alfred/contracts';
import type { Prisma } from '@alfred/database';
import { type PrismaClient } from '@alfred/database';
import {
  accountFor,
  defaultRegistry,
  issueGrant,
  type ToolPolicyRegistry,
} from '@alfred/permissions';
import type { Tx, TaskService } from '../task-service.js';

export class ApprovalNotFoundError extends Error {}
export class ApprovalAlreadyDecidedError extends Error {
  constructor(readonly status: string) {
    super(`approval already ${status.toLowerCase()}`);
  }
}
export class ApprovalExpiredError extends Error {
  constructor() {
    super('approval expired');
  }
}

/** Tools whose approval is about one Gmail draft (`args.draftId`): a newer request for the draft replaces older ones. */
const DRAFT_TOOLS = ['gmail_send_draft', 'gmail_schedule_draft'];

/**
 * Close pending approvals the owner no longer needs to answer (their draft was replaced or deleted, or the same send
 * was asked for again). They end EXPIRED, a run left with nothing to wait for is cancelled without a word, and a late
 * "yes" quoting one is told it is no longer waiting. Returns how many were closed.
 */
export async function retireApprovals(
  prisma: PrismaClient,
  tasks: TaskService,
  where: Prisma.ApprovalWhereInput,
  reason: string,
): Promise<number> {
  const rows = await prisma.approval.findMany({
    where: { ...where, status: 'PENDING' },
    select: { id: true, runId: true, tool: true },
  });
  let closed = 0;
  const runs = new Set<string>();
  for (const r of rows) {
    const u = await prisma.approval.updateMany({
      where: { id: r.id, status: 'PENDING' },
      data: { status: 'EXPIRED', decidedAt: new Date() },
    });
    if (u.count !== 1) continue;
    closed++;
    runs.add(r.runId);
    const task = await prisma.task.findUnique({ where: { runId: r.runId }, select: { id: true } });
    if (task)
      await tasks.event(prisma, task.id, 'approval.superseded', {
        approvalId: r.id,
        tool: r.tool,
        reason,
      });
  }
  for (const runId of runs) {
    if (await prisma.approval.count({ where: { runId, status: 'PENDING' } })) continue;
    const task = await prisma.task.findUnique({ where: { runId }, select: { id: true } });
    // only a run that is waiting on these approvals; one that is working keeps going
    if (task)
      await tasks.transition(task.id, ['WAITING_APPROVAL'], 'CANCELLED', {
        finishedAt: new Date(),
      });
  }
  return closed;
}

export interface ApprovalServiceOptions {
  /** HMAC key shared with the MCP server. */
  secret: string;
  /** How long a pending request waits for the user. */
  approvalTtlMs?: number;
  /** How long an issued grant stays usable. Short: it should be used right after approval. */
  grantTtlMs?: number;
  registry?: ToolPolicyRegistry;
}

export interface RunDecisions {
  grants: ApprovalGrant[];
  rejectedToolCallIds: string[];
}

export class ApprovalService {
  private readonly registry: ToolPolicyRegistry;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tasks: TaskService,
    private readonly o: ApprovalServiceOptions,
  ) {
    this.registry = o.registry ?? defaultRegistry;
  }

  /** Idempotent per (run, tool call): a re-run of the handler does not duplicate requests. */
  /** `previews`: toolCallId -> what the owner is shown (from the policy's read-only preview tool). */
  async createPending(runId: string, pending: PendingApproval[], previews?: Map<string, unknown>) {
    const expiresAt = new Date(Date.now() + (this.o.approvalTtlMs ?? 24 * 3600_000));
    const policyFor = (tool: string) => this.registry.require(tool);
    const out = [];
    for (const p of pending) {
      const account = accountFor(policyFor(p.tool), p.args);
      const row = await this.prisma.approval.upsert({
        where: { runId_providerCallId: { runId, providerCallId: p.toolCallId } },
        create: {
          runId,
          providerCallId: p.toolCallId,
          tool: p.tool,
          account,
          args: p.args as Prisma.InputJsonValue,
          actionHash: p.actionHash,
          expiresAt,
          ...(previews?.has(p.toolCallId)
            ? { preview: previews.get(p.toolCallId) as Prisma.InputJsonValue }
            : {}),
        },
        update: {}, // never reset a decision that was already made
      });
      out.push(row);
      // One open question per draft: asking again (or for another account spelling of the same send) replaces the
      // older ones, so a bare "yes" never has several of the same email to choose between.
      const draftId = (p.args as { draftId?: unknown } | null)?.draftId;
      if (DRAFT_TOOLS.includes(p.tool) && typeof draftId === 'string')
        await retireApprovals(
          this.prisma,
          this.tasks,
          {
            tool: { in: DRAFT_TOOLS },
            args: { path: ['draftId'], equals: draftId },
            id: { not: row.id },
          },
          'the same draft was asked about again',
        );
    }
    return out;
  }

  /**
   * Approve or reject. Exactly one decision per approval (the PENDING -> X update is atomic), so
   * a replayed WhatsApp reply or a double click fails with ApprovalAlreadyDecidedError.
   */
  async decide(approvalId: string, decision: 'approve' | 'reject', via: 'whatsapp' | 'api') {
    const result = await this.prisma.$transaction(async (tx) => {
      const a = await tx.approval.findUnique({ where: { id: approvalId } });
      if (!a) throw new ApprovalNotFoundError();
      if (a.status !== 'PENDING') throw new ApprovalAlreadyDecidedError(a.status);
      const now = new Date();
      if (a.expiresAt <= now) {
        await tx.approval.update({
          where: { id: a.id },
          data: { status: 'EXPIRED', decidedAt: now },
        });
        await this.resumeIfDecided(tx, a.runId);
        return 'expired' as const; // throwing here would roll back the expiry we just recorded
      }
      let data: Prisma.ApprovalUpdateManyMutationInput;
      if (decision === 'approve') {
        const grant = issueGrant(this.o.secret, {
          approvalId: a.id,
          tool: a.tool,
          account: a.account,
          args: a.args,
          ttlMs: this.o.grantTtlMs ?? 15 * 60_000,
        });
        data = {
          status: 'APPROVED',
          grant: grant as unknown as Prisma.InputJsonValue,
          grantNonce: grant.nonce,
        };
      } else data = { status: 'REJECTED' };
      const r = await tx.approval.updateMany({
        where: { id: a.id, status: 'PENDING' },
        data: { ...data, decidedAt: now, decidedVia: via },
      });
      if (r.count !== 1) throw new ApprovalAlreadyDecidedError('decided');
      const task = await tx.task.findUnique({ where: { runId: a.runId }, select: { id: true } });
      if (task)
        await this.tasks.event(tx, task.id, `approval.${decision}d`, {
          approvalId: a.id,
          tool: a.tool,
          via,
        });
      await this.resumeIfDecided(tx, a.runId);
      return tx.approval.findUniqueOrThrow({ where: { id: a.id } });
    });
    if (result === 'expired') throw new ApprovalExpiredError();
    return result;
  }

  /** What the resumed run needs: usable grants and the calls the user turned down. */
  async decisionsFor(runId: string, now = new Date()): Promise<RunDecisions> {
    const rows = await this.prisma.approval.findMany({
      where: { runId, status: { in: ['APPROVED', 'REJECTED', 'EXPIRED'] } },
    });
    return {
      grants: rows
        .flatMap((r) =>
          r.status === 'APPROVED' && r.grant ? [r.grant as unknown as ApprovalGrant] : [],
        )
        .filter((g) => g.expiresAt > now.getTime()),
      rejectedToolCallIds: rows
        .filter((r) => r.status === 'REJECTED' || r.status === 'EXPIRED')
        .map((r) => r.providerCallId),
    };
  }

  /** Expire overdue requests and wake runs whose approvals are all decided (covers lost wake-ups). */
  async sweep(now = new Date()): Promise<{ expired: number; resumed: number }> {
    const overdue = await this.prisma.approval.findMany({
      where: { status: 'PENDING', expiresAt: { lte: now } },
      select: { id: true, runId: true },
    });
    let expired = 0;
    for (const a of overdue) {
      const r = await this.prisma.approval.updateMany({
        where: { id: a.id, status: 'PENDING' },
        data: { status: 'EXPIRED', decidedAt: now },
      });
      expired += r.count;
    }
    const waiting = await this.prisma.task.findMany({
      where: { status: 'WAITING_APPROVAL', runId: { not: null } },
      select: { runId: true },
    });
    let resumed = 0;
    for (const t of waiting)
      resumed += (await this.prisma.$transaction((tx) => this.resumeIfDecided(tx, t.runId!)))
        ? 1
        : 0;
    return { expired, resumed };
  }

  /** When the next pending approval expires (sweep() then expires it and resumes its run), or null. */
  async nextExpiry(): Promise<Date | null> {
    const a = await this.prisma.approval.findFirst({
      where: { status: 'PENDING' },
      orderBy: { expiresAt: 'asc' },
      select: { expiresAt: true },
    });
    return a?.expiresAt ?? null;
  }

  /** Re-queue the run's task once no approval is still PENDING. Returns true if it was woken. */
  private async resumeIfDecided(tx: Tx, runId: string): Promise<boolean> {
    const [pending, decided] = await Promise.all([
      tx.approval.count({ where: { runId, status: 'PENDING' } }),
      tx.approval.count({ where: { runId, status: { not: 'PENDING' } } }),
    ]);
    if (pending > 0 || decided === 0) return false;
    const task = await tx.task.findUnique({ where: { runId }, select: { id: true } });
    if (!task) return false;
    return this.tasks.requeue(task.id, ['WAITING_APPROVAL'], 0, undefined, { tx });
  }
}
