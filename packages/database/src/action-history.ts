import type { PrismaClient } from './generated/client.js';

export interface ActionRecord {
  at: Date;
  tool: string;
  args: unknown;
  status: string;
  outcome: string | null;
  /** The tool's result as it was returned to the model (ids, new state), when it was recorded. */
  result: unknown;
  runId: string;
}

/**
 * What Alfred actually did, newest first, from the tool-call journal and the stored tool results. This is what lets a
 * model resolve "undo that", "the reminder you just cancelled" or "do the same for the other one" from facts instead
 * of from its memory of an earlier chat message.
 */
export async function listRecentActions(
  prisma: PrismaClient,
  o: { tools: string[]; sinceHours?: number; limit?: number; conversationId?: string },
): Promise<ActionRecord[]> {
  if (o.tools.length === 0) return [];
  const since = new Date(Date.now() - (o.sinceHours ?? 24) * 3_600_000);
  const calls = await prisma.toolCall.findMany({
    where: {
      tool: { in: o.tools },
      createdAt: { gt: since },
      ...(o.conversationId ? { run: { conversationId: o.conversationId } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(o.limit ?? 12, 100),
  });
  if (calls.length === 0) return [];
  const msgs = await prisma.runMessage.findMany({
    where: {
      role: 'tool',
      OR: calls.map((c) => ({ runId: c.runId, toolCallId: c.providerCallId })),
    },
    select: { runId: true, toolCallId: true, content: true },
  });
  const byKey = new Map(msgs.map((m) => [`${m.runId}:${m.toolCallId}`, m.content]));
  return calls.map((c) => {
    let result: unknown;
    try {
      const env = JSON.parse(byKey.get(`${c.runId}:${c.providerCallId}`) ?? 'null') as {
        result?: unknown;
      } | null;
      result = env?.result;
    } catch {
      result = undefined;
    }
    return {
      at: c.createdAt,
      tool: c.tool,
      args: c.args,
      status: c.status,
      outcome: c.outcome,
      result,
      runId: c.runId,
    };
  });
}
