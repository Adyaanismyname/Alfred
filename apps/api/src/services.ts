import type { PrismaClient } from '@alfred/database';
import type { ConversationService, MemoryService } from '@alfred/memory';
import type { ApprovalService, RunService, TaskService } from '@alfred/task-engine';

/** Application services the controllers use. Built once in main.ts, replaceable in tests. */
export interface Services {
  prisma: PrismaClient;
  ownerId: string;
  tasks: TaskService;
  runs: RunService;
  approvals: ApprovalService;
  memories: MemoryService;
  conversations: ConversationService;
}
