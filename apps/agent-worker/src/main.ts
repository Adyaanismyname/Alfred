import { createServer } from 'node:http';
import {
  agentArchEnv,
  agentLimitsEnv,
  approvalEnv,
  baseEnv,
  databaseEnv,
  groqEnv,
  limitsFromEnv,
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
import { AcademicScheduler, Scheduler } from '@alfred/scheduler';
import {
  FallbackProvider,
  GatedProvider,
  RateLimitGate,
  RetryingProvider,
  type LlmProvider,
} from '@alfred/llm-provider';
import { GroqProvider } from '@alfred/llm-provider/groq';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  CHAT_PERSONA,
  CHAT_STYLE,
  createAgentRunHandler,
  createTaskQueue,
  OutboxDispatcher,
  Reaper,
  RunService,
  redisConnectionFromUrl,
  RedisRateStore,
  startTaskWorker,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { z } from 'zod';
import { createLmsSyncHandler, LMS_SYNC_TASK } from './lms.js';

const env = parseEnv(
  baseEnv
    .extend(databaseEnv.shape)
    .extend(mcpClientEnv.shape)
    .extend(approvalEnv.shape)
    .extend(agentLimitsEnv.shape)
    .extend(agentArchEnv.shape)
    .extend(groqEnv.shape)
    .extend(lmsScheduleEnv.shape)
    .extend({
      REDIS_URL: z.string().min(1),
      WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
      WORKER_HEALTH_PORT: z.coerce.number().default(3200),
      /** Also send one tiny tool-calling request per model profile at startup (costs a few tokens). */
      GROQ_PROBE_TOOLS: z.enum(['true', 'false']).default('false'),
    }),
);
const log = createLogger({ service: 'agent-worker', level: env.LOG_LEVEL });
const workerId = `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

async function main() {
  const prisma = createPrisma(env.DATABASE_URL);

  // --- LLM: models come from env only. Refuse to start with models Groq doesn't list.
  // `chat` (live conversation) is a separate profile. Unset, or the same model as `reasoning`, it simply shares
  // that model and its prices; a different model needs its own prices so spend limits stay meaningful.
  const chatModel =
    env.GROQ_MODEL_CHAT && env.GROQ_MODEL_CHAT !== env.GROQ_MODEL_REASONING
      ? env.GROQ_MODEL_CHAT
      : undefined;
  if (
    chatModel &&
    (env.GROQ_PRICE_CHAT_INPUT_PER_MTOK === undefined ||
      env.GROQ_PRICE_CHAT_OUTPUT_PER_MTOK === undefined)
  )
    throw new Error(
      'GROQ_MODEL_CHAT is a different model from GROQ_MODEL_REASONING, so GROQ_PRICE_CHAT_INPUT_PER_MTOK and GROQ_PRICE_CHAT_OUTPUT_PER_MTOK are required',
    );
  const groq = new GroqProvider({
    apiKey: env.GROQ_API_KEY,
    models: {
      fast: env.GROQ_MODEL_FAST,
      reasoning: env.GROQ_MODEL_REASONING,
      ...(chatModel ? { chat: chatModel } : {}),
    },
    pricing: {
      fast: {
        inputPerMTokUsd: env.GROQ_PRICE_FAST_INPUT_PER_MTOK,
        outputPerMTokUsd: env.GROQ_PRICE_FAST_OUTPUT_PER_MTOK,
      },
      reasoning: {
        inputPerMTokUsd: env.GROQ_PRICE_REASONING_INPUT_PER_MTOK,
        outputPerMTokUsd: env.GROQ_PRICE_REASONING_OUTPUT_PER_MTOK,
      },
      ...(chatModel
        ? {
            chat: {
              inputPerMTokUsd: env.GROQ_PRICE_CHAT_INPUT_PER_MTOK!,
              outputPerMTokUsd: env.GROQ_PRICE_CHAT_OUTPUT_PER_MTOK!,
            },
          }
        : {}),
    },
    timeoutMs: env.GROQ_REQUEST_TIMEOUT_MS,
  });
  const models = await groq.validateModels();
  const missing = models.filter((m) => !m.available);
  if (missing.length)
    throw new Error(
      `Groq does not list these configured models as active: ${missing.map((m) => `${m.profile}=${m.model}`).join(', ')}`,
    );
  if (env.GROQ_PROBE_TOOLS === 'true') {
    for (const m of models) {
      if (!(await groq.probeToolCalling(m.profile)))
        throw new Error(
          `model ${m.model} (${m.profile}) did not produce a tool call in the startup probe`,
        );
      log.info({ profile: m.profile, model: m.model }, 'tool-calling probe passed');
    }
  } else
    log.warn('tool-calling support is NOT probed at startup (set GROQ_PROBE_TOOLS=true to verify)');
  // Shared across workers through Redis: background runs leave part of Groq's budget for the owner's requests, and a
  // 429 seen by one worker pauses all of them until Groq's retry-after.
  const rateStore = new RedisRateStore(redisConnectionFromUrl(env.REDIS_URL));
  const gate = new RateLimitGate(rateStore, {
    reserve: env.LLM_BACKGROUND_RESERVE,
    onWait: (i) => log.info(i, 'LLM call waiting for the shared rate budget'),
  });
  let core: LlmProvider = new GatedProvider(groq, gate);
  // Fallback model for when the main models' Groq limits are used up: it has its own budget (and its own gate state).
  const fbStore = env.GROQ_MODEL_FALLBACK
    ? new RedisRateStore(redisConnectionFromUrl(env.REDIS_URL), 'alfred:llm:ratelimit:fallback')
    : undefined;
  if (env.GROQ_MODEL_FALLBACK && fbStore) {
    if (
      env.GROQ_PRICE_FALLBACK_INPUT_PER_MTOK === undefined ||
      env.GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK === undefined
    )
      throw new Error(
        'GROQ_MODEL_FALLBACK needs GROQ_PRICE_FALLBACK_INPUT_PER_MTOK and GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK',
      );
    const fb = env.GROQ_MODEL_FALLBACK;
    const price = {
      inputPerMTokUsd: env.GROQ_PRICE_FALLBACK_INPUT_PER_MTOK,
      outputPerMTokUsd: env.GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK,
    };
    const fbGroq = new GroqProvider({
      apiKey: env.GROQ_API_KEY,
      models: { fast: fb, reasoning: fb, chat: fb },
      pricing: { fast: price, reasoning: price, chat: price },
      timeoutMs: env.GROQ_REQUEST_TIMEOUT_MS,
    });
    if ((await fbGroq.validateModels()).some((m) => !m.available))
      throw new Error(`Groq does not list GROQ_MODEL_FALLBACK=${fb} as an active model`);
    const fbGate = new RateLimitGate(fbStore, {
      reserve: env.LLM_BACKGROUND_RESERVE,
      onWait: (i) => log.info({ ...i, model: fb }, 'LLM call waiting for the shared rate budget'),
    });
    core = new FallbackProvider(core, new GatedProvider(fbGroq, fbGate), {
      primaryBlocked: () => gate.blocked(),
      onFallback: (i) =>
        log.warn({ ...i, model: fb }, 'main model rate-limited: using the fallback model'),
    });
    log.info({ model: fb }, 'fallback model enabled');
  }
  const llm = new RetryingProvider(core, {
    maxAttempts: 4,
    baseDelayMs: 500,
    maxDelayMs: 20_000,
    // A rate-limit wait must be visible: it looks exactly like a slow model from the outside.
    onRetry: (i) => log.warn(i, 'LLM call retrying'),
  });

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
        answerMode: env.AGENT_ANSWER_MODE,
        toolMode: env.AGENT_TOOL_MODE,
        recentActions: env.AGENT_RECENT_ACTIONS,
        reasoningEffort: env.AGENT_REASONING_EFFORT,
      },
      persona: CHAT_PERSONA,
      styleNote: CHAT_STYLE,
      log,
    }),
    ...(env.LMS_ENABLED ? { [LMS_SYNC_TASK]: createLmsSyncHandler(tools) } : {}),
  };

  const connection = redisConnectionFromUrl(env.REDIS_URL);
  const queue = createTaskQueue(connection);
  const runner = new TaskRunner(prisma, taskService, handlers, { workerId, log });
  const worker = startTaskWorker(connection, runner, { concurrency: env.WORKER_CONCURRENCY, log });
  const dispatcher = new OutboxDispatcher(prisma, queue, { log });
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

  log.info({ workerId, concurrency: env.WORKER_CONCURRENCY }, 'agent worker started');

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
    await worker.close(); // waits for in-flight tasks; anything cut off is recovered by the reaper
    await Promise.allSettled([
      queue.close(),
      tools.close(),
      rateStore.close(),
      fbStore?.close(),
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
