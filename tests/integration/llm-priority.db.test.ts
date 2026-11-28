import { afterAll, beforeEach, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import type { PrismaClient } from '@alfred/database';
import type { LlmProvider } from '@alfred/llm-provider';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  createAgentRunHandler,
  RunService,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';

dbDescribe('LLM call priority follows the run origin', () => {
  const prisma: PrismaClient = testPrisma();
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDb(prisma));

  it('owner requests are interactive; scheduled briefings and system runs are background', async () => {
    const seen: Array<string | undefined> = [];
    const scripted = new ScriptedProvider(Array.from({ length: 10 }, () => ({ text: 'ok' })));
    const llm: LlmProvider = {
      name: 'mock',
      chat: (r, o) => (seen.push(o?.priority), scripted.chat(r, o)),
    };
    const tasks = new TaskService(prisma);
    const handler = createAgentRunHandler({
      prisma,
      llm,
      tools: {
        listTools: async () => [],
        callTool: async () => ({ isError: true, content: 'none' }),
      } as never,
      permissions: new DefaultPermissionEngine(defaultRegistry, 's'.repeat(40)),
      registry: defaultRegistry,
      limits: AgentLimits.parse({}),
      approvals: new ApprovalService(prisma, tasks, { secret: 's'.repeat(40) }),
      conversations: new ConversationService(prisma),
      memories: new MemoryService(prisma),
      timezone: 'Asia/Karachi',
      log: createLogger({ service: 't', level: 'silent' }),
    });
    const runner = new TaskRunner(prisma, tasks, { [AGENT_RUN_TASK]: handler }, { workerId: 'w' });
    const runs = new RunService(prisma, tasks);
    for (const origin of ['whatsapp', 'scheduler', 'api', 'system'] as const) {
      const s = await runs.start({ message: `hi from ${origin}`, origin });
      await runner.process(s.taskId);
    }
    expect(seen.slice(0, 4)).toEqual(['interactive', 'background', 'interactive', 'background']);
    // queue order too: an interactive task outranks background ones queued before it
    const p = await prisma.task.findMany({
      orderBy: { createdAt: 'asc' },
      select: { priority: true },
    });
    expect(p.map((x) => x.priority)).toEqual([100, 0, 100, 0]);
  });
});
