import { Prisma, type PrismaClient, type ToolCallStatus } from '@alfred/database';
import type { RunJournal } from '@alfred/agent-core';
import type { ToolOutcome } from '@alfred/contracts';

const STATUS: Record<ToolOutcome, ToolCallStatus> = {
  ok: 'SUCCEEDED',
  tool_error: 'FAILED',
  timeout: 'FAILED',
  blocked: 'DENIED',
  invalid_arguments: 'FAILED',
  invalid_output: 'FAILED',
  unknown_outcome: 'UNKNOWN_OUTCOME',
};

/**
 * Postgres-backed journal. `beginToolCall` commits (row + approval consumption) BEFORE the tool is
 * invoked, so after any crash the database says "this call may have started". Side-effecting calls
 * in that state are never re-executed.
 */
export class PrismaRunJournal implements RunJournal {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly runId: string,
  ) {}

  async beginToolCall(
    c: Parameters<RunJournal['beginToolCall']>[0],
  ): Promise<'started' | 'already_started'> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.toolCall.create({
          data: {
            runId: this.runId,
            providerCallId: c.toolCallId,
            tool: c.tool,
            args: c.args as Prisma.InputJsonValue,
            actionHash: c.actionHash,
            status: 'RUNNING',
            sideEffect: c.sideEffect,
            grantNonce: c.grantNonce,
            idempotencyKey: c.idempotencyKey,
          },
        });
        // DB-level single use, in addition to the MCP server's nonce store.
        if (c.grantNonce) {
          await tx.approval.updateMany({
            where: { grantNonce: c.grantNonce, status: 'APPROVED' },
            data: { status: 'CONSUMED' },
          });
        }
      });
      return 'started';
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        return 'already_started';
      throw e;
    }
  }

  async completeToolCall(c: Parameters<RunJournal['completeToolCall']>[0]): Promise<void> {
    await this.prisma.toolCall.updateMany({
      where: { runId: this.runId, providerCallId: c.toolCallId },
      data: {
        status: STATUS[c.outcome],
        outcome: c.outcome,
        durationMs: c.durationMs,
        completedAt: new Date(),
      },
    });
  }
}
