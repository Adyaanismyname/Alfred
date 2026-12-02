import { createServer } from 'node:http';
import {
  agentArchEnv,
  agentLimitsEnv,
  approvalEnv,
  baseEnv,
  cloudflareEnv,
  entrimEnv,
  toolSelectorEnv,
  codingEnv,
  databaseEnv,
  groqEnv,
  limitsFromEnv,
  llmRoutingEnv,
  lmsScheduleEnv,
  mcpClientEnv,
  parseEnv,
} from '@alfred/config';
import { AgentLimits } from '@alfred/contracts';
import {
  createPrisma,
  listen,
  missingWakeupTriggers,
  NOTIFY_OUTBOX,
  NOTIFY_RUNS,
  NOTIFY_SCHEDULE,
  wakeable,
} from '@alfred/database';
import { NotificationService } from '@alfred/integrations';
import { HttpCodingRunner } from '@alfred/integrations/coding';
import { AcademicScheduler, Scheduler } from '@alfred/scheduler';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  CODING_QUEUE,
  CODING_TASK,
  CHAT_PERSONA,
  CHAT_STYLE,
  createAgentRunHandler,
  createTaskQueue,
  OutboxDispatcher,
  Reaper,
  RunService,
  rateKey,
  redisConnectionFromUrl,
  RedisRateStore,
  RedisUsageStore,
  startTaskWorker,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { z } from 'zod';
import { createCodingHandler } from './coding.js';
import { createToolSelection } from './jev.js';
import { buildLlm } from './llm.js';
import { createLmsSyncHandler, LMS_SYNC_TASK } from './lms.js';

const env = parseEnv(
  baseEnv
    .extend(databaseEnv.shape)
    .extend(mcpClientEnv.shape)
    .extend(approvalEnv.shape)
    .extend(agentLimitsEnv.shape)
    .extend(agentArchEnv.shape)
    .extend(groqEnv.shape)
    .extend(llmRoutingEnv.shape)
    .extend(cloudflareEnv.shape)
    .extend(entrimEnv.shape)
    .extend(toolSelectorEnv.shape)
    .extend(lmsScheduleEnv.shape)
    .extend({
      REDIS_URL: z.string().min(1),
      WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
      WORKER_HEALTH_PORT: z.coerce.number().default(3200),
      /** Also send one tiny tool-calling request per model profile at startup (costs a few tokens). */
      GROQ_PROBE_TOOLS: z.enum(['true', 'false']).default('false'),
    }),
);
const coding = parseEnv(codingEnv);
const log = createLogger({ service: 'agent-worker', level: env.LOG_LEVEL });
const workerId = `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

async function main() {
  const prisma = createPrisma(env.DATABASE_URL);

  // --- LLM: models come from env only. Providers, their order and failover are assembled in llm.ts.
  // Rate state and daily usage live in Redis, shared by every worker.
  const stores: Array<{ close(): Promise<void> }> = [];
  const usage = new RedisUsageStore(redisConnectionFromUrl(env.REDIS_URL));
  stores.push(usage);
  const { llm, routes, groq } = await buildLlm(env, {
    usage,
    log,
    rateStore: (route) => {
      const s = new RedisRateStore(redisConnectionFromUrl(env.REDIS_URL), rateKey(route));
      stores.push(s);
      return s;
    },
  });
  log.info({ providers: routes.map((r) => `${r.provider}:${r.model('chat')}`) }, 'inference ready');
  if (groq && env.GROQ_PROBE_TOOLS === 'true') {
    for (const profile of ['fast', 'reasoning', 'chat'] as const) {
      if (!(await groq.probeToolCalling(profile)))
        throw new Error(`the ${profile} model did not produce a tool call in the startup probe`);
      log.info({ profile }, 'tool-calling probe passed');
    }
  } else
    log.warn('tool-calling support is NOT probed at startup (set GROQ_PROBE_TOOLS=true to verify)');

  const tools = new McpToolClient({
    url: env.MCP_SERVER_URL,
    token: env.MCP_AUTH_TOKEN,
    onWarn: (m, c) => log.warn(c, m),
  });
  const taskService = new TaskService(prisma);
  const approvals = new ApprovalService(prisma, taskService, {
    secret: env.APPROVAL_SIGNING_SECRET,
    approvalTtlMs: env.APPROVAL_TTL_HOURS * 3600_000,
    grantTtlMs: env.APPROVAL_GRANT_TTL_MINUTES * 60_000,
  });
  const handlers = {
    [AGENT_RUN_TASK]: createAgentRunHandler({
      prisma,
      llm,
      tools,
      approvals,
      registry: defaultRegistry,
      permissions: new DefaultPermissionEngine(defaultRegistry, env.APPROVAL_SIGNING_SECRET),
      limits: AgentLimits.parse(limitsFromEnv(env)),
      conversations: new ConversationService(prisma),
      memories: new MemoryService(prisma, { onWarn: (m, c) => log.warn(c, m) }),
      timezone: env.USER_TIMEZONE,
      architecture: {
        shadowChecks: env.AGENT_SHADOW_CHECKS,
        toolMode: env.AGENT_TOOL_MODE,
        toolCacheTokens: env.AGENT_TOOL_CACHE_TOKENS,
        recentActions: env.AGENT_RECENT_ACTIONS,
        reasoningEffort: env.AGENT_REASONING_EFFORT,
      },
      selection: createToolSelection(env, log, {
        // a billing warning outlives a restart
        switchedOffBefore:
          env.TOOL_SELECTOR !== 'off' &&
          (await prisma.taskEvent.count({
            where: {
              type: 'agent.tools.selected',
              data: { path: ['switchedOff'], equals: true },
              ...(env.TOOL_SELECTOR_ACKNOWLEDGED
                ? { at: { gt: env.TOOL_SELECTOR_ACKNOWLEDGED } }
                : {}),
            },
          })) > 0,
      }),
      persona: CHAT_PERSONA,
      styleNote: CHAT_STYLE,
      log,
    }),
    ...(env.LMS_ENABLED ? { [LMS_SYNC_TASK]: createLmsSyncHandler(tools) } : {}),
    // Delegated coding (docs/CODING.md): turns run in the isolated coding-runner; this process only records them.
    ...(coding.CODING_ENABLED
      ? {
          [CODING_TASK]: createCodingHandler({
            prisma,
            runner: new HttpCodingRunner(coding.CODING_RUNNER_URL, coding.CODING_RUNNER_TOKEN!),
            notifications: new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE }),
            budgetUsd: coding.CODING_MAX_BUDGET_USD,
            maxTurns: coding.CODING_MAX_TURNS,
            timeoutMs: coding.CODING_TIMEOUT_MINUTES * 60_000,
            log,
          }),
        }
      : {}),
  };

  const connection = redisConnectionFromUrl(env.REDIS_URL);
  const queue = createTaskQueue(connection);
  const runner = new TaskRunner(prisma, taskService, handlers, { workerId, log });
  const worker = startTaskWorker(connection, runner, { concurrency: env.WORKER_CONCURRENCY, log });
  // Coding turns take minutes: their own queue and slot(s), so chat replies never wait behind them.
  const codingQueue = coding.CODING_ENABLED ? createTaskQueue(connection, CODING_QUEUE) : undefined;
  const codingWorker = coding.CODING_ENABLED
    ? startTaskWorker(connection, runner, {
        concurrency: coding.CODING_CONCURRENCY,
        queueName: CODING_QUEUE,
        log,
      })
    : undefined;
  const dispatcher = new OutboxDispatcher(prisma, queue, {
    log,
    queues: codingQueue ? { [CODING_QUEUE]: codingQueue } : {},
  });
  const reaper = new Reaper(prisma, taskService, handlers, { log });
  dispatcher.start();
  reaper.start();
  // Time-driven work runs here, in the always-on worker: scheduled briefings and responsibility follow-ups.
  const runService = new RunService(prisma, taskService);
  const scheduler = new Scheduler({
    prisma,
    runs: runService,
    notifications: new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE }),
    timezone: env.USER_TIMEZONE,
    log,
  });
  scheduler.start();
  // Academic follow-through (LMS): periodic sync task + deterministic notifications, reminders and briefing.
  const academic = env.LMS_ENABLED
    ? new AcademicScheduler({
        prisma,
        notifications: new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE }),
        timezone: env.USER_TIMEZONE,
        log,
        sync: {
          intervalMinutes: env.LMS_SYNC_INTERVAL_MINUTES,
          enqueue: async (key) =>
            void (await taskService.create({
              type: LMS_SYNC_TASK,
              payload: {},
              correlationId: crypto.randomUUID(),
              idempotencyKey: key,
              maxAttempts: 1,
            })),
        },
      })
    : undefined;
  academic?.start();
  void missingWakeupTriggers(prisma).then(
    (m) =>
      m.length &&
      log.error({ missing: m }, 'wake-up triggers missing: consumers fall back to reconciliation'),
    () => undefined,
  );
  // Approvals expire at a known time: a timer for the earliest one, re-armed when an approval is created.
  const sweep = wakeable(
    async () => (await approvals.sweep(), approvals.nextExpiry()),
    (e) => log.error({ err: String(e) }, 'approval sweep failed'),
  );
  sweep.wake();
  // Everything this process reacts to arrives as a NOTIFY (see docs/EVENTS.md); nothing here polls.
  const wakeups = listen(
    env.DATABASE_URL,
    [NOTIFY_OUTBOX, NOTIFY_RUNS, NOTIFY_SCHEDULE],
    (ch) => {
      if (ch === NOTIFY_OUTBOX) {
        dispatcher.wake();
        reaper.wake();
      } else if (ch === NOTIFY_RUNS) sweep.wake();
      else {
        scheduler.wake();
        academic?.wake();
      }
    },
    (e) => log.warn({ err: String(e) }, 'LISTEN failed; reconnecting'),
  );

  // --- health: used by the container health check
  const health = createServer((req, res) => {
    if (req.url !== '/healthz') return void res.writeHead(404).end();
    prisma.$queryRaw`SELECT 1`.then(
      () =>
        res.writeHead(worker.isRunning() ? 200 : 503).end(worker.isRunning() ? 'ok' : 'stopped'),
      () => res.writeHead(503).end('db unavailable'),
    );
  }).listen(env.WORKER_HEALTH_PORT, '0.0.0.0');

  log.info(
    { workerId, concurrency: env.WORKER_CONCURRENCY, coding: coding.CODING_ENABLED },
    'agent worker started',
  );

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig }, 'draining');
    dispatcher.stop();
    await wakeups.close();
    reaper.stop();
    scheduler.stop();
    academic?.stop();
    sweep.stop();
    health.close();
    // Running coding turns are not waited for (they take minutes): the reaper marks them interrupted.
    void codingWorker?.close(true);
    await worker.close(); // waits for in-flight tasks; anything cut off is recovered by the reaper
    await Promise.allSettled([
      queue.close(),
      codingQueue?.close(),
      tools.close(),
      ...stores.map((s) => s.close()),
      prisma.$disconnect(),
    ]);
    process.exit(0);
  };
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => void shutdown(s));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
