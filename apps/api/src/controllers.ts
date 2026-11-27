import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  GoneException,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { OwnerGuard } from './auth.guard.js';
import { SERVICES } from './tokens.js';
import type { Services } from './services.js';
import { ZodPipe } from './zod.pipe.js';
import {
  ApprovalAlreadyDecidedError,
  ApprovalExpiredError,
  ApprovalNotFoundError,
} from '@alfred/task-engine';
import { SensitiveContentError } from '@alfred/memory';

const uuid = z.uuid();
const Paging = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) });

/** Explicit projections: grants, payload internals and similar never leave the API. */
const APPROVAL = {
  id: true,
  runId: true,
  tool: true,
  account: true,
  args: true,
  actionHash: true,
  status: true,
  expiresAt: true,
  decidedAt: true,
  decidedVia: true,
  createdAt: true,
} as const;
const TASK = {
  id: true,
  type: true,
  status: true,
  priority: true,
  runId: true,
  attemptCount: true,
  maxAttempts: true,
  availableAt: true,
  lastError: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  cancelRequestedAt: true,
} as const;

// ------------------------------------------------------------------ runs
const StartRunBody = z.object({
  message: z.string().trim().min(1).max(8000),
  conversationId: uuid.optional(),
  profile: z.enum(['fast', 'reasoning']).default('fast'),
});

@ApiTags('runs')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/runs')
export class RunsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Post()
  @HttpCode(202)
  @ApiOperation({ summary: 'Start an agent run. Returns immediately; poll GET /v1/runs/:id' })
  async start(
    @Body(new ZodPipe(StartRunBody)) body: z.infer<typeof StartRunBody>,
    @Headers('idempotency-key') idem?: string,
  ) {
    if (idem !== undefined && !/^[\w.:-]{1,128}$/.test(idem))
      throw new BadRequestException('invalid Idempotency-Key');
    const r = await this.s.runs.start({
      userId: this.s.ownerId,
      message: body.message,
      origin: 'dashboard',
      conversationId: body.conversationId,
      profile: body.profile,
      idempotencyKey: idem ? `api:${idem}` : undefined,
    });
    return {
      runId: r.runId,
      taskId: r.taskId,
      conversationId: r.conversationId,
      created: r.created,
    };
  }

  @Get()
  async list(@Query(new ZodPipe(Paging)) q: z.infer<typeof Paging>) {
    const runs = await this.s.prisma.agentRun.findMany({
      where: { userId: this.s.ownerId },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
    });
    return { runs };
  }

  @Get(':id')
  async get(@Param('id', new ZodPipe(uuid)) id: string) {
    const run = await this.s.prisma.agentRun.findFirst({
      where: { id, userId: this.s.ownerId },
      include: { task: { select: TASK } },
    });
    if (!run) throw new NotFoundException();
    const [answer, approvals] = await Promise.all([
      this.s.prisma.message.findFirst({
        where: { runId: id, role: 'ASSISTANT' },
        orderBy: { seq: 'desc' },
        select: { content: true },
      }),
      this.s.prisma.approval.findMany({
        where: { runId: id },
        select: APPROVAL,
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return { run, answer: answer?.content ?? null, approvals };
  }
}

// ------------------------------------------------------------------ tasks
const ReconcileBody = z.object({
  toolCallId: z.string().min(1).max(200),
  resolution: z.enum(['performed', 'not_performed']),
  note: z.string().max(500).optional(),
});
const TaskList = Paging.extend({ status: z.string().optional() });

@ApiTags('tasks')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/tasks')
export class TasksController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  async list(@Query(new ZodPipe(TaskList)) q: z.infer<typeof TaskList>) {
    const tasks = await this.s.prisma.task.findMany({
      where: { userId: this.s.ownerId, ...(q.status ? { status: q.status as never } : {}) },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
      select: TASK,
    });
    return { tasks };
  }

  @Get(':id')
  async get(@Param('id', new ZodPipe(uuid)) id: string) {
    const task = await this.s.prisma.task.findFirst({
      where: { id, userId: this.s.ownerId },
      select: { ...TASK, attempts: { orderBy: { number: 'asc' } } },
    });
    if (!task) throw new NotFoundException();
    return { task };
  }

  @Get(':id/events')
  @ApiOperation({
    summary: 'Execution history for timelines (live streaming arrives with the dashboard)',
  })
  async events(@Param('id', new ZodPipe(uuid)) id: string, @Query('after') after?: string) {
    await this.owned(id);
    const events = await this.s.prisma.taskEvent.findMany({
      where: { taskId: id, id: { gt: Number(after) || 0 } },
      orderBy: { id: 'asc' },
      take: 500,
    });
    return { events };
  }

  @Post(':id/cancel')
  @HttpCode(202)
  async cancel(@Param('id', new ZodPipe(uuid)) id: string) {
    await this.owned(id);
    return { result: await this.s.tasks.cancel(id) };
  }

  @Post(':id/reconcile')
  @ApiOperation({
    summary: 'Declare whether a side-effecting action with an unknown outcome actually happened',
  })
  async reconcile(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Body(new ZodPipe(ReconcileBody)) b: z.infer<typeof ReconcileBody>,
  ) {
    await this.owned(id);
    const ok = await this.s.runs.reconcile(id, b.toolCallId, b.resolution, b.note);
    if (!ok) throw new ConflictException('task is not awaiting reconciliation for that tool call');
    return { reconciled: true };
  }

  private async owned(id: string) {
    const t = await this.s.prisma.task.findFirst({
      where: { id, userId: this.s.ownerId },
      select: { id: true },
    });
    if (!t) throw new NotFoundException();
  }
}

// ------------------------------------------------------------------ approvals
const ApprovalList = Paging.extend({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CONSUMED']).optional(),
});

@ApiTags('approvals')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/approvals')
export class ApprovalsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  async list(@Query(new ZodPipe(ApprovalList)) q: z.infer<typeof ApprovalList>) {
    const approvals = await this.s.prisma.approval.findMany({
      where: { userId: this.s.ownerId, status: q.status },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
      select: APPROVAL,
    });
    return { approvals };
  }

  @Post(':id/approve')
  async approve(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.decide(id, 'approve');
  }

  @Post(':id/reject')
  async reject(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.decide(id, 'reject');
  }

  private async decide(id: string, decision: 'approve' | 'reject') {
    const mine = await this.s.prisma.approval.findFirst({
      where: { id, userId: this.s.ownerId },
      select: { id: true },
    });
    if (!mine) throw new NotFoundException();
    try {
      const a = await this.s.approvals.decide(id, decision, 'dashboard');
      return { approval: { id: a.id, status: a.status, decidedAt: a.decidedAt } };
    } catch (e) {
      if (e instanceof ApprovalNotFoundError) throw new NotFoundException();
      if (e instanceof ApprovalAlreadyDecidedError) throw new ConflictException(e.message);
      if (e instanceof ApprovalExpiredError) throw new GoneException('approval expired');
      throw e;
    }
  }
}

// ------------------------------------------------------------------ memories
const Kind = z.enum([
  'PREFERENCE',
  'PROJECT',
  'CONTACT',
  'COURSE',
  'RESPONSIBILITY',
  'ROUTINE',
  'COMMUNICATION',
  'RULE',
  'FACT',
]);
const MemoryCreate = z.object({
  kind: Kind,
  key: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9_.-]+$/)
    .optional(),
  content: z.string().trim().min(1).max(2000),
  expiresAt: z.coerce.date().optional(),
});
const MemoryPatch = z.object({
  kind: Kind.optional(),
  key: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9_.-]+$/)
    .nullable()
    .optional(),
  content: z.string().trim().min(1).max(2000).optional(),
});
const MemoryQuery = Paging.extend({
  q: z.string().min(1).max(200).optional(),
  status: z.enum(['PROPOSED', 'CONFIRMED']).optional(),
  kind: Kind.optional(),
});

@ApiTags('memories')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/memories')
export class MemoriesController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  @ApiOperation({
    summary:
      'Inspect stored memories (with provenance). `q` searches text and, if configured, semantically',
  })
  async list(@Query(new ZodPipe(MemoryQuery)) q: z.infer<typeof MemoryQuery>) {
    const memories = q.q
      ? await this.s.memories.search(this.s.ownerId, q.q, q.limit)
      : await this.s.memories.list(this.s.ownerId, {
          status: q.status,
          kind: q.kind,
          limit: q.limit,
        });
    return { memories };
  }

  @Post()
  @ApiOperation({ summary: 'Add a memory you state yourself (stored as confirmed)' })
  async create(@Body(new ZodPipe(MemoryCreate)) b: z.infer<typeof MemoryCreate>) {
    try {
      return await this.s.memories.create(this.s.ownerId, { ...b, source: 'USER_STATED' });
    } catch (e) {
      if (e instanceof SensitiveContentError) throw new ConflictException(e.message);
      throw e;
    }
  }

  @Patch(':id')
  async edit(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Body(new ZodPipe(MemoryPatch)) b: z.infer<typeof MemoryPatch>,
  ) {
    try {
      const m = await this.s.memories.edit(this.s.ownerId, id, b);
      if (!m) throw new NotFoundException();
      return { memory: m };
    } catch (e) {
      if (e instanceof SensitiveContentError) throw new ConflictException(e.message);
      throw e;
    }
  }

  @Post(':id/confirm')
  @HttpCode(204)
  async confirm(@Param('id', new ZodPipe(uuid)) id: string) {
    if (!(await this.s.memories.confirm(this.s.ownerId, id))) throw new NotFoundException();
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', new ZodPipe(uuid)) id: string) {
    if (!(await this.s.memories.delete(this.s.ownerId, id))) throw new NotFoundException();
  }
}

// ------------------------------------------------------------------ conversations
@ApiTags('conversations')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/conversations')
export class ConversationsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  async list(@Query(new ZodPipe(Paging)) q: z.infer<typeof Paging>) {
    return {
      conversations: await this.s.prisma.conversation.findMany({
        where: { userId: this.s.ownerId },
        orderBy: { updatedAt: 'desc' },
        take: q.limit,
        select: { id: true, title: true, updatedAt: true, createdAt: true },
      }),
    };
  }

  @Get(':id/messages')
  async messages(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Query(new ZodPipe(Paging)) q: z.infer<typeof Paging>,
  ) {
    const c = await this.s.prisma.conversation.findFirst({
      where: { id, userId: this.s.ownerId },
      select: { id: true },
    });
    if (!c) throw new NotFoundException();
    const messages = await this.s.prisma.message.findMany({
      where: { conversationId: id },
      orderBy: { seq: 'desc' },
      take: q.limit,
      select: { seq: true, role: true, content: true, runId: true, createdAt: true },
    });
    return { messages: messages.reverse() };
  }
}
