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
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { OwnerGuard } from './auth.guard.js';
import { SERVICES } from './tokens.js';
import type { GoogleAdmin, Services } from './services.js';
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
  profile: z.enum(['fast', 'reasoning', 'chat']).default('fast'),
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
      message: body.message,
      origin: 'api',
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
      orderBy: { createdAt: 'desc' },
      take: q.limit,
    });
    return { runs };
  }

  @Get(':id')
  async get(@Param('id', new ZodPipe(uuid)) id: string) {
    const run = await this.s.prisma.agentRun.findFirst({
      where: { id },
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
      where: { ...(q.status ? { status: q.status as never } : {}) },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
      select: TASK,
    });
    return { tasks };
  }

  @Get(':id')
  async get(@Param('id', new ZodPipe(uuid)) id: string) {
    const task = await this.s.prisma.task.findFirst({
      where: { id },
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
      where: { id },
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
      where: { status: q.status },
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
      where: { id },
      select: { id: true },
    });
    if (!mine) throw new NotFoundException();
    try {
      const a = await this.s.approvals.decide(id, decision, 'api');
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
      ? await this.s.memories.search(q.q, q.limit)
      : await this.s.memories.list({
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
      return await this.s.memories.create({ ...b, source: 'USER_STATED' });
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
      const m = await this.s.memories.edit(id, b);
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
    if (!(await this.s.memories.confirm(id))) throw new NotFoundException();
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', new ZodPipe(uuid)) id: string) {
    if (!(await this.s.memories.delete(id))) throw new NotFoundException();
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
      where: { id },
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

// ------------------------------------------------------------------ WhatsApp maintenance
// Private operations surface (owner token). WhatsApp itself is the daily interface; these exist for you, over
// SSH or curl, to see whether it is healthy, link it (QR) and unstick delivery.
const OutboxQuery = z.object({
  status: z.enum(['PENDING', 'SENDING', 'SENT', 'FAILED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

@ApiTags('whatsapp')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/channels/whatsapp')
export class WhatsAppAdminController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  @ApiOperation({ summary: 'Link state and queue depths (the QR code is not included)' })
  async status() {
    const p = this.s.prisma;
    const day = new Date(Date.now() - 86_400_000);
    const [link, inFlight, failedIn, pending, failedOut, lastSent, lastIn] = await Promise.all([
      p.setting.findUnique({ where: { key: 'whatsapp.link' } }),
      p.channelMessage.count({ where: { status: { in: ['RECEIVED', 'BUFFERED', 'DISPATCHED'] } } }),
      p.channelMessage.count({ where: { status: 'FAILED', receivedAt: { gt: day } } }),
      p.channelOutbound.count({ where: { status: { in: ['PENDING', 'SENDING'] } } }),
      p.channelOutbound.count({ where: { status: 'FAILED' } }),
      p.channelOutbound.findFirst({
        where: { status: 'SENT' },
        orderBy: { sentAt: 'desc' },
        select: { sentAt: true },
      }),
      p.channelMessage.findFirst({ orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } }),
    ]);
    const { qr: _qr, ...linkInfo } = (link?.value as Record<string, unknown> | null) ?? {
      state: 'not_started',
    };
    return {
      link: linkInfo,
      inbox: { inFlight, failedLast24h: failedIn, lastReceivedAt: lastIn?.receivedAt ?? null },
      outbox: { pending, failed: failedOut, lastSentAt: lastSent?.sentAt ?? null },
    };
  }

  /** Linking a device grants full access to the WhatsApp account, so the QR code is only ever served here. */
  @Get('qr')
  @ApiOperation({
    summary: 'The current QR code payload to scan (only while the link is waiting for one)',
  })
  async qr() {
    const link = await this.s.prisma.setting.findUnique({ where: { key: 'whatsapp.link' } });
    const v = (link?.value as { state?: string; qr?: string } | null) ?? {};
    return { state: v.state ?? 'not_started', qr: v.state === 'qr' ? (v.qr ?? null) : null };
  }

  @Get('outbox')
  async outbox(@Query(new ZodPipe(OutboxQuery)) q: z.infer<typeof OutboxQuery>) {
    return {
      messages: await this.s.prisma.channelOutbound.findMany({
        where: { status: q.status },
        orderBy: { createdAt: 'desc' },
        take: q.limit,
        select: {
          id: true,
          kind: true,
          status: true,
          attempts: true,
          lastError: true,
          createdAt: true,
          sentAt: true,
        },
      }),
    };
  }

  @Post('outbox/:id/retry')
  @HttpCode(204)
  async retry(@Param('id', new ZodPipe(uuid)) id: string) {
    const r = await this.s.prisma.channelOutbound.updateMany({
      where: { id, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, availableAt: new Date(), lastError: null },
    });
    if (r.count !== 1) throw new NotFoundException();
  }

  @Post('test')
  @HttpCode(202)
  @ApiOperation({ summary: 'Queue a test message to the owner' })
  async test() {
    const at = new Date();
    await this.s.prisma.channelOutbound.create({
      data: {
        dedupeKey: `test:${at.toISOString()}`,
        kind: 'notification',
        text: `Test message from Alfred (${at.toISOString()}).`,
      },
    });
    return { queued: true };
  }
}

// ------------------------------------------------------------------ diagnostics
// Read-only evidence about what the model is actually doing in production: which models answered, how big the
// requests are, how long each stage takes, and whether rate limits are in play. No message text is ever returned.
const DiagQuery = z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) });
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

@ApiTags('diagnostics')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/diagnostics')
export class DiagnosticsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get('llm')
  @ApiOperation({
    summary: 'Model usage, latency by stage, retries, rate-limit state and failures',
  })
  async llm(@Query(new ZodPipe(DiagQuery)) q: z.infer<typeof DiagQuery>) {
    const p = this.s.prisma;
    const since = new Date(Date.now() - q.hours * 3_600_000);
    const rows = <T>(r: T[]) =>
      r.map((x) =>
        Object.fromEntries(
          Object.entries(x as object).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]),
        ),
      );

    const usage = await p.$queryRaw<unknown[]>`
      SELECT provider, model, count(*)::int AS calls, sum("inputTokens")::int AS "totalIn", sum("outputTokens")::int AS "totalOut",
             round(avg("inputTokens"))::int AS "avgIn", percentile_cont(0.95) WITHIN GROUP (ORDER BY "inputTokens")::int AS "p95In",
             max("inputTokens")::int AS "maxIn", round(avg("outputTokens"))::int AS "avgOut", max("outputTokens")::int AS "maxOut",
             percentile_cont(0.5) WITHIN GROUP (ORDER BY "latencyMs")::int AS "p50LatencyMs",
             percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs")::int AS "p95LatencyMs"
      FROM model_usage WHERE at > ${since} GROUP BY provider, model ORDER BY calls DESC`;

    const switches = await p.$queryRaw<unknown[]>`
      SELECT s->>'from' AS "from", s->>'reason' AS reason, data->>'provider' AS "answeredBy", count(*)::int AS n
      FROM task_events, jsonb_array_elements(data->'switches') s
      WHERE type = 'agent.llm' AND at > ${since} AND jsonb_typeof(data->'switches') = 'array'
      GROUP BY 1, 2, 3 ORDER BY n DESC`;

    // Why each provider was chosen, and how the estimate compared with what the provider reported.
    const routing = await p.$queryRaw<unknown[]>`
      SELECT data->>'provider' AS provider, data->>'model' AS model, data->'routing'->>'why' AS why,
             data->'routing'->>'priority' AS priority, count(*)::int AS calls,
             round(avg((data->'routing'->>'estimatedInputTokens')::int))::int AS "avgEstimatedIn",
             round(avg((data->>'inputTokens')::int))::int AS "avgActualIn",
             round(avg((data->'routing'->>'estimatedOutputTokens')::int))::int AS "avgEstimatedOut",
             round(avg((data->>'outputTokens')::int))::int AS "avgActualOut",
             coalesce(sum((data->>'cachedInputTokens')::int), 0)::int AS "cachedIn",
             sum((data->'routing'->>'estimatedNeurons')::int)::int AS "estimatedNeurons",
             sum((data->>'neurons')::int)::int AS neurons,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY (data->>'latencyMs')::int)::int AS "p50LatencyMs",
             coalesce(sum((data->>'waitedMs')::int), 0)::int AS "totalWaitedMs"
      FROM task_events WHERE type = 'agent.llm' AND at > ${since} AND data ? 'routing'
      GROUP BY 1, 2, 3, 4 ORDER BY calls DESC`;

    const recentRouting = await p.$queryRaw<unknown[]>`
      SELECT at, data->>'provider' AS provider, data->>'model' AS model, (data->>'inputTokens')::int AS "inputTokens",
             (data->>'outputTokens')::int AS "outputTokens", (data->>'neurons')::int AS neurons,
             (data->>'latencyMs')::int AS "latencyMs", (data->>'waitedMs')::int AS "waitedMs",
             data->'routing' AS routing
      FROM task_events WHERE type = 'agent.llm' AND at > ${since} AND data ? 'routing'
      ORDER BY at DESC LIMIT 20`;

    // Counted per call attempt by every worker, failed ones included; resets with the UTC day.
    const providersToday = (await this.s.inference?.().catch(() => null))?.map((r) => ({
      ...r,
      ...(r.today.neuronLimit !== undefined
        ? { neuronsRemaining: Math.max(0, r.today.neuronLimit - (r.today.neurons ?? 0)) }
        : {}),
      // the provider refused its allowance: since when, how often, and when a request may next try
      ...(r.rate.allocation
        ? {
            allocationBlocked: {
              since: new Date(r.rate.allocation.since).toISOString(),
              refusals: r.rate.allocation.refusals,
              nextProbeAt: new Date(r.rate.allocation.probeAt).toISOString(),
            },
          }
        : {}),
    }));

    const runs = await p.$queryRaw<unknown[]>`
      SELECT profile, status::text AS status, count(*)::int AS n, round(avg(iterations)::numeric, 1)::float AS "avgIterations",
             round(avg("toolCallCount")::numeric, 1)::float AS "avgToolCalls"
      FROM agent_runs WHERE "createdAt" > ${since} GROUP BY 1, 2 ORDER BY n DESC`;

    const failures = await p.$queryRaw<unknown[]>`
      SELECT coalesce("failureReason", "limitHit", 'unknown') AS reason, count(*)::int AS n
      FROM agent_runs WHERE "createdAt" > ${since} AND status = 'FAILED' GROUP BY 1 ORDER BY n DESC`;

    // Where the time goes for messages that came in over WhatsApp, stage by stage (ms).
    const stages = await p.$queryRaw<unknown[]>`
      WITH per_run AS (
        SELECT r.id, min(cm."receivedAt") AS first_in, r."createdAt" AS run_created, t."startedAt" AS task_started,
               r."finishedAt" AS run_finished, o."sentAt" AS sent
        FROM agent_runs r
        JOIN channel_messages cm ON cm."runId" = r.id
        LEFT JOIN tasks t ON t."runId" = r.id
        LEFT JOIN channel_outbound o ON o."dedupeKey" = 'run:' || r.id::text || ':' || r.status::text
        WHERE r."createdAt" > ${since} AND r.status = 'SUCCEEDED'
        GROUP BY r.id, t."startedAt", o."sentAt")
      SELECT count(*)::int AS runs,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (run_created - first_in)) * 1000)::int AS "batchingP50Ms",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (task_started - run_created)) * 1000)::int AS "queueP50Ms",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (task_started - run_created)) * 1000)::int AS "queueP95Ms",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (run_finished - task_started)) * 1000)::int AS "modelWorkP50Ms",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (run_finished - task_started)) * 1000)::int AS "modelWorkP95Ms",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (sent - run_finished)) * 1000)::int AS "deliveryP50Ms",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (sent - run_finished)) * 1000)::int AS "deliveryP95Ms",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (sent - first_in)) * 1000)::int AS "totalP50Ms",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (sent - first_in)) * 1000)::int AS "totalP95Ms"
      FROM per_run WHERE sent IS NOT NULL`;

    const events = await p.$queryRaw<unknown[]>`
      SELECT count(*)::int AS calls,
             count(*) FILTER (WHERE (data->>'attempts')::int > 1)::int AS "retriedCalls",
             coalesce(sum((data->>'waitedMs')::int), 0)::int AS "totalWaitedMs",
             count(*) FILTER (WHERE data->>'finishReason' = 'length')::int AS "truncatedByTokenLimit",
             min((data->>'remainingTokens')::int) AS "minRemainingTokens",
             count(*) FILTER (WHERE data ? 'remainingTokens')::int AS "callsWithRateLimitHeaders"
      FROM task_events WHERE type = 'agent.llm' AND at > ${since}`;

    // What finding tools costs, with or without a selector. The token and neuron sums cover only calls recorded since
    // calls were marked as asking for tools; for older records use scripts/tool-baseline.sql.
    const discovery = await p.$queryRaw<unknown[]>`
      SELECT count(DISTINCT "taskId") FILTER (WHERE type = 'agent.llm')::int AS runs,
        count(*) FILTER (WHERE type = 'agent.llm')::int AS "llmCalls",
        count(*) FILTER (WHERE type = 'agent.tool.requested' AND data->>'tool' IN ('use_tools', 'find_tools'))::int AS "discoveryCalls",
        count(DISTINCT "taskId") FILTER (WHERE type = 'agent.tool.requested' AND data->>'tool' IN ('use_tools', 'find_tools'))::int AS "runsWithDiscovery",
        count(*) FILTER (WHERE type = 'agent.tool.denied' AND data->>'reason' LIKE '%was not loaded%')::int AS "unloadedCalls",
        count(*) FILTER (WHERE type = 'agent.llm.failed' AND data->>'message' LIKE '%not in request.tools%')::int AS "rejectedByProvider",
        count(*) FILTER (WHERE type = 'agent.llm' AND data->>'discovery' = 'true')::int AS "discoveryLlmCalls",
        coalesce(sum((data->>'inputTokens')::int) FILTER (WHERE type = 'agent.llm' AND data->>'discovery' = 'true'), 0)::int AS "discoveryInputTokens",
        coalesce(sum((data->>'neurons')::int) FILTER (WHERE type = 'agent.llm' AND data->>'discovery' = 'true'), 0)::int AS "discoveryNeurons",
        coalesce(sum((data->>'waitedMs')::int) FILTER (WHERE type = 'agent.llm' AND data->>'discovery' = 'true'), 0)::int AS "discoveryWaitedMs",
        round(avg((data->>'offeredToolTokens')::int))::int AS "avgOfferedToolTokens",
        (SELECT coalesce(jsonb_object_agg(via, n), '{}') FROM (
          SELECT data->>'via' AS via, count(*) AS n FROM task_events
          WHERE type = 'agent.tools.loaded' AND at > ${since} GROUP BY 1) v) AS "loadedDuringRuns"
      FROM task_events WHERE at > ${since} AND type LIKE 'agent.%'`;

    // The tool selector, if one is configured. "called" counts tool calls made by runs that had a selection, and
    // "calledAndPicked" those it had picked: in shadow mode that is its recall on real requests (cached and
    // directly named tools included, so it can only understate what was available).
    const selector = await p.$queryRaw<unknown[]>`
      SELECT s.data->>'mode' AS mode, count(*)::int AS selections,
        count(*) FILTER (WHERE s.data ? 'failure')::int AS failures,
        count(*) FILTER (WHERE s.data->>'switchedOff' = 'true')::int AS "switchedOff",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY (s.data->>'latencyMs')::int)::int AS "p50LatencyMs",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY (s.data->>'latencyMs')::int)::int AS "p95LatencyMs",
        round(avg((s.data->>'candidates')::int))::int AS "avgCandidates",
        round(avg(jsonb_array_length(s.data->'tools')), 2)::float AS "avgPicked",
        round(avg((s.data->>'toolTokens')::int))::int AS "avgPickedTokens",
        coalesce(sum((s.data->>'inputTokens')::int), 0)::int AS "inputTokens",
        coalesce(sum((s.data->>'outputTokens')::int), 0)::int AS "outputTokens",
        coalesce(sum((s.data->>'costUsd')::numeric), 0)::float AS "costUsd",
        string_agg(DISTINCT s.data->>'billingSource', ',') AS "billingSources",
        coalesce(sum(c.called), 0)::int AS called,
        coalesce(sum(c.picked), 0)::int AS "calledAndPicked"
      FROM task_events s
      LEFT JOIN LATERAL (
        SELECT count(*) AS called, count(*) FILTER (WHERE s.data->'tools' ? (x.data->>'tool')) AS picked
        FROM task_events x
        WHERE x."taskId" = s."taskId" AND x.type = 'agent.tool.requested' AND NOT s.data ? 'failure'
          AND x.data->>'tool' NOT IN ('use_tools', 'find_tools', 'util_calculate')) c ON true
      WHERE s.type = 'agent.tools.selected' AND s.at > ${since}
      GROUP BY 1 ORDER BY 1`;

    // Whole runs, grouped by how their tools were chosen: what to compare before and after turning a selector on.
    const toolModes = await p.$queryRaw<unknown[]>`
      SELECT CASE WHEN r."toolSelection" IS NULL THEN 'none'
                  WHEN r."toolSelection" ? 'failure' THEN 'fallback'
                  ELSE r."toolSelection"->>'mode' END AS mode,
        count(*)::int AS runs,
        count(*) FILTER (WHERE r.status = 'SUCCEEDED')::int AS succeeded,
        round(avg(r.iterations)::numeric, 2)::float AS "avgModelCalls",
        round(avg(r."inputTokens"))::int AS "avgInputTokens",
        round(avg(r."outputTokens"))::int AS "avgOutputTokens",
        round(avg(n.neurons))::int AS "avgNeurons",
        round(avg(n.offered))::int AS "avgOfferedToolTokens",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (r."finishedAt" - r."createdAt")) * 1000)::int AS "p50RunMs",
        percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (r."finishedAt" - r."createdAt")) * 1000)::int AS "p95RunMs"
      FROM agent_runs r
      LEFT JOIN LATERAL (
        SELECT coalesce(sum((e.data->>'neurons')::int), 0) AS neurons,
               avg((e.data->>'offeredToolTokens')::int) AS offered
        FROM tasks t JOIN task_events e ON e."taskId" = t.id AND e.type = 'agent.llm'
        WHERE t."runId" = r.id) n ON true
      WHERE r."createdAt" > ${since} GROUP BY 1 ORDER BY runs DESC`;

    const recentFailures = await p.$queryRaw<unknown[]>`
      SELECT at, data->>'kind' AS kind, (data->>'status')::int AS status, data->>'message' AS message
      FROM task_events WHERE type = 'agent.llm.failed' AND at > ${since} ORDER BY at DESC LIMIT 10`;

    return {
      windowHours: q.hours,
      note: "Latency per call (model_usage) excludes time spent waiting between retries; see events.totalWaitedMs. Rate-limit and retry fields exist only for calls made after this endpoint shipped. neuronsRemaining is what is left of Alfred's own UTC-day budget, not a promise from Cloudflare: see neuronsLast24h and allocationBlocked.",
      modelUsage: rows(usage),
      providerSwitches: rows(switches),
      routing: rows(routing),
      recentRouting: rows(recentRouting),
      providersToday: providersToday ?? null,
      runs: rows(runs),
      runFailures: rows(failures),
      whatsappStagesMs: rows(stages).map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, num(v)])),
      ),
      llmEvents: rows(events),
      toolDiscovery: rows(discovery)[0] ?? null,
      toolSelector: rows(selector),
      toolModes: rows(toolModes),
      recentLlmFailures: rows(recentFailures),
    };
  }
}

// Real latency between two instants, for before/after comparisons of a deploy on production traffic.
const LatencyQuery = z
  .object({ from: z.coerce.date(), to: z.coerce.date().default(() => new Date()) })
  .refine(
    (q) => q.to > q.from && q.to.getTime() - q.from.getTime() <= 31 * 86_400_000,
    'from < to, at most 31 days',
  );
const ms = (a: string, b: string, p = 0.5) =>
  `percentile_cont(${p}) WITHIN GROUP (ORDER BY extract(epoch FROM (${b} - ${a})) * 1000)::int`;

/** Separate controller so the route reads `/v1/diagnostics/latency`; same guard, same no-content rule. */
@ApiTags('diagnostics')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/diagnostics')
export class LatencyDiagnosticsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get('latency')
  @ApiOperation({
    summary:
      'Measured end-to-end latency on real traffic between two instants: WhatsApp replies by stage, notification delivery, message bursts',
  })
  async latency(@Query(new ZodPipe(LatencyQuery)) q: z.infer<typeof LatencyQuery>) {
    const p = this.s.prisma;
    const fix = (r: unknown[]) =>
      r.map((x) => Object.fromEntries(Object.entries(x as object).map(([k, v]) => [k, num(v)])));
    // Stages of a WhatsApp reply. "pause" = from the LAST message of a burst to the run being created (the typing
    // pause plus batching); "total" = from the FIRST message to the reply being handed to WhatsApp.
    const replies = await p.$queryRawUnsafe<unknown[]>(
      `WITH per_run AS (
        SELECT r.id, min(cm."receivedAt") AS first_in, max(cm."receivedAt") AS last_in, count(cm.*) AS msgs,
               r."createdAt" AS created, t."startedAt" AS started, r."finishedAt" AS finished, o."sentAt" AS sent
        FROM agent_runs r
        JOIN channel_messages cm ON cm."runId" = r.id
        LEFT JOIN tasks t ON t."runId" = r.id
        LEFT JOIN channel_outbound o ON o."dedupeKey" = 'run:' || r.id::text || ':' || r.status::text
        WHERE r.origin = 'whatsapp' AND r.status = 'SUCCEEDED' AND r."createdAt" >= $1 AND r."createdAt" < $2
        GROUP BY r.id, t."startedAt", o."sentAt")
      SELECT count(*)::int AS replies,
        ${ms('last_in', 'created')} AS "pauseP50Ms", ${ms('last_in', 'created', 0.95)} AS "pauseP95Ms",
        ${ms('created', 'started')} AS "queueP50Ms", ${ms('created', 'started', 0.95)} AS "queueP95Ms",
        ${ms('started', 'finished')} AS "agentP50Ms", ${ms('started', 'finished', 0.95)} AS "agentP95Ms",
        ${ms('finished', 'sent')} AS "deliveryP50Ms", ${ms('finished', 'sent', 0.95)} AS "deliveryP95Ms",
        ${ms('first_in', 'sent')} AS "totalP50Ms", ${ms('first_in', 'sent', 0.95)} AS "totalP95Ms",
        (count(*) FILTER (WHERE msgs > 1))::int AS "repliesFromBursts"
      FROM per_run WHERE sent IS NOT NULL AND started IS NOT NULL`,
      q.from,
      q.to,
    );
    // The same totals split by whether any call of the run had to pass a provider over.
    const failover = await p.$queryRawUnsafe<unknown[]>(
      `WITH per_run AS (
        SELECT r.id, min(cm."receivedAt") AS first_in, o."sentAt" AS sent,
               EXISTS (SELECT 1 FROM task_events e WHERE e."taskId" = t.id AND e.type = 'agent.llm'
                       AND jsonb_typeof(e.data->'switches') = 'array') AS switched
        FROM agent_runs r
        JOIN channel_messages cm ON cm."runId" = r.id
        JOIN tasks t ON t."runId" = r.id
        JOIN channel_outbound o ON o."dedupeKey" = 'run:' || r.id::text || ':' || r.status::text
        WHERE r.origin = 'whatsapp' AND r.status = 'SUCCEEDED' AND r."createdAt" >= $1 AND r."createdAt" < $2
        GROUP BY r.id, t.id, o."sentAt")
      SELECT switched, count(*)::int AS replies,
        ${ms('first_in', 'sent')} AS "totalP50Ms", ${ms('first_in', 'sent', 0.95)} AS "totalP95Ms"
      FROM per_run WHERE sent IS NOT NULL GROUP BY switched ORDER BY switched`,
      q.from,
      q.to,
    );
    // Reminders, briefings, alerts: from when they were due (created or deferred to) to handed to WhatsApp.
    const notes = await p.$queryRawUnsafe<unknown[]>(
      `SELECT count(*)::int AS delivered,
        ${ms('greatest(n."createdAt", n."availableAt")', 'o."sentAt"')} AS "deliveryP50Ms",
        ${ms('greatest(n."createdAt", n."availableAt")', 'o."sentAt"', 0.95)} AS "deliveryP95Ms"
      FROM notifications n JOIN channel_outbound o ON o."dedupeKey" = 'notif:' || n.id::text
      WHERE o."sentAt" IS NOT NULL AND n."createdAt" >= $1 AND n."createdAt" < $2`,
      q.from,
      q.to,
    );
    // How the owner actually types: gaps between consecutive messages. This decides whether the pause earns its cost.
    const gaps = await p.$queryRawUnsafe<unknown[]>(
      `WITH g AS (
        SELECT extract(epoch FROM ("receivedAt" - lag("receivedAt") OVER (ORDER BY "receivedAt"))) * 1000 AS gap
        FROM channel_messages WHERE channel = 'whatsapp' AND "receivedAt" >= $1 AND "receivedAt" < $2)
      SELECT count(gap)::int AS "messagesAfterAnother",
        (count(*) FILTER (WHERE gap < 1000))::int AS "within1s",
        (count(*) FILTER (WHERE gap < 2000))::int AS "within2s",
        (count(*) FILTER (WHERE gap < 4000))::int AS "within4s",
        (count(*) FILTER (WHERE gap < 20000))::int AS "within20s"
      FROM g`,
      q.from,
      q.to,
    );
    return {
      from: q.from.toISOString(),
      to: q.to.toISOString(),
      note: 'Production traffic only (real WhatsApp, real model). Compare a window before a deploy with one after it.',
      whatsappReplies: fix(replies)[0],
      whatsappRepliesByFailover: (failover as Array<Record<string, unknown>>).map((r) => ({
        switchedProvider: r.switched,
        replies: num(r.replies),
        totalP50Ms: num(r.totalP50Ms),
        totalP95Ms: num(r.totalP95Ms),
      })),
      notifications: fix(notes)[0],
      messageGaps: fix(gaps)[0],
    };
  }
}

// ------------------------------------------------------------------ integrations
const ConnectBody = z.object({
  features: z
    .array(
      z.enum(['gmail_read', 'gmail_compose', 'gmail_modify', 'calendar_read', 'calendar_write']),
    )
    .min(1)
    .default(['gmail_read', 'gmail_compose']),
});

const google = (s: Services): GoogleAdmin => {
  if (!s.google)
    throw new BadRequestException(
      'Google is not configured: set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and CREDENTIAL_ENCRYPTION_KEY',
    );
  return s.google;
};

@ApiTags('integrations')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/integrations')
export class IntegrationsController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  @ApiOperation({ summary: 'Connected accounts (no secrets)' })
  async list() {
    return {
      accounts: await this.s.prisma.integrationAccount.findMany({
        where: { status: { not: 'DISCONNECTED' } },
        orderBy: { connectedAt: 'asc' },
        select: {
          id: true,
          provider: true,
          label: true,
          status: true,
          scopes: true,
          authError: true,
          connectedAt: true,
        },
      }),
    };
  }

  @Post('google/connect')
  @ApiOperation({
    summary: 'Start connecting a Google account: open the returned url in a browser',
  })
  async connect(@Body(new ZodPipe(ConnectBody)) b: z.infer<typeof ConnectBody>) {
    try {
      const { url } = await google(this.s).start(b.features);
      return { url, expiresInMinutes: 10 };
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(e instanceof Error ? e.message : 'could not start');
    }
  }

  @Post(':id/disconnect')
  @ApiOperation({ summary: 'Revoke access at Google and delete the stored tokens' })
  async disconnect(@Param('id', new ZodPipe(uuid)) id: string) {
    try {
      return await google(this.s).disconnect(id);
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(e instanceof Error ? e.message : 'could not disconnect');
    }
  }
}

const CallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4000).optional(),
  error: z.string().max(200).optional(),
});
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1 style="font-size:1.3rem">${esc(title)}</h1><p>${esc(text)}</p></body>`;

/**
 * Where Google sends the browser back. No owner token (a browser has none): the single-use, 10-minute `state` created
 * by /connect is the proof, and the PKCE verifier never leaves the server.
 */
@ApiTags('integrations')
@Controller('v1/integrations/google/callback')
export class GoogleCallbackController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  @Get()
  async callback(
    @Query(new ZodPipe(CallbackQuery)) q: z.infer<typeof CallbackQuery>,
    @Res() res: { status(n: number): { type(t: string): { send(b: string): void } } },
  ) {
    const reply = (status: number, title: string, text: string) =>
      res.status(status).type('html').send(page(title, text));
    if (q.error || !q.state || !q.code)
      return reply(
        400,
        'Not connected',
        'Google did not grant access. Start again from Alfred if you want to connect.',
      );
    try {
      const r = await google(this.s).complete(q.state, q.code);
      return reply(
        200,
        'Connected',
        `Alfred can now use ${r.label} (${r.features.join(', ').replace(/_/g, ' ')}). You can close this tab.`,
      );
    } catch {
      return reply(
        400,
        'Not connected',
        'This link is invalid, expired or was already used. Start again from Alfred.',
      );
    }
  }
}
