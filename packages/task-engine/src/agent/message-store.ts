import type { Prisma, PrismaClient } from '@alfred/database';
import type { LlmMessage, LlmToolCall } from '@alfred/llm-provider';

/** Persists the exact LLM message list of a run so it can be resumed after any restart. */
export class RunMessageStore {
  constructor(private readonly prisma: PrismaClient) {}

  /** Idempotent per (runId, seq): replaying an append after a crash is harmless. */
  async append(runId: string, seq: number, m: LlmMessage): Promise<void> {
    const data = {
      role: m.role,
      content: m.content ?? null,
      toolCalls:
        m.role === 'assistant' && m.toolCalls
          ? (m.toolCalls as unknown as Prisma.InputJsonValue)
          : undefined,
      toolCallId: m.role === 'tool' ? m.toolCallId : null,
    };
    await this.prisma.runMessage.upsert({
      where: { runId_seq: { runId, seq } },
      create: { runId, seq, ...data },
      update: data,
    });
  }

  async load(runId: string): Promise<LlmMessage[]> {
    const rows = await this.prisma.runMessage.findMany({
      where: { runId },
      orderBy: { seq: 'asc' },
    });
    return rows.map((r): LlmMessage => {
      switch (r.role) {
        case 'assistant':
          return {
            role: 'assistant',
            content: r.content,
            ...(r.toolCalls ? { toolCalls: r.toolCalls as unknown as LlmToolCall[] } : {}),
          };
        case 'tool':
          return { role: 'tool', toolCallId: r.toolCallId ?? '', content: r.content ?? '' };
        case 'system':
          return { role: 'system', content: r.content ?? '' };
        default:
          return { role: 'user', content: r.content ?? '' };
      }
    });
  }
}
