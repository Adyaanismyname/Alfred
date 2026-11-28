import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import {
  apiEnv,
  approvalEnv,
  baseEnv,
  embeddingsEnv,
  mcpClientEnv,
  parseEnv,
} from '@alfred/config';
import { createPrisma } from '@alfred/database';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService, OpenAiCompatibleEmbeddings } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import {
  ApprovalService,
  redisConnectionFromUrl,
  RedisUsageStore,
  RunService,
  TaskService,
} from '@alfred/task-engine';
import { AppModule } from './app.module.js';
import { mcpGoogleAdmin } from './services.js';

async function bootstrap() {
  const env = parseEnv(
    baseEnv.extend(apiEnv.shape).extend(mcpClientEnv.shape).extend(approvalEnv.shape),
  );
  const emb = parseEnv(embeddingsEnv);
  const log = createLogger({ service: 'api', level: env.LOG_LEVEL });

  const prisma = createPrisma(env.DATABASE_URL);
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  redis.on('error', () => undefined); // surfaced through /health/ready, not as unhandled events
  const gateway = new McpToolClient({
    url: env.MCP_SERVER_URL,
    token: env.MCP_AUTH_TOKEN,
    onWarn: (m, c) => log.warn(c, m),
  });

  const tasks = new TaskService(prisma);
  const usage = new RedisUsageStore(redisConnectionFromUrl(env.REDIS_URL));
  const embedder = emb.EMBEDDINGS_BASE_URL
    ? new OpenAiCompatibleEmbeddings({
        baseUrl: emb.EMBEDDINGS_BASE_URL,
        apiKey: emb.EMBEDDINGS_API_KEY,
        model: emb.EMBEDDINGS_MODEL!,
      })
    : undefined;
  const services = {
    prisma,
    tasks,
    runs: new RunService(prisma, tasks),
    approvals: new ApprovalService(prisma, tasks, {
      secret: env.APPROVAL_SIGNING_SECRET,
      approvalTtlMs: env.APPROVAL_TTL_HOURS * 3600_000,
      grantTtlMs: env.APPROVAL_GRANT_TTL_MINUTES * 60_000,
    }),
    memories: new MemoryService(prisma, { embedder, onWarn: (m, c) => log.warn(c, m) }),
    conversations: new ConversationService(prisma),
    inference: () => usage.snapshot(),
    google: mcpGoogleAdmin(env.MCP_SERVER_URL, env.MCP_AUTH_TOKEN),
  };

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register({
      config: { ownerToken: env.API_OWNER_TOKEN, openApiEnabled: env.OPENAPI_ENABLED },
      log,
      gateway,
      services,
      checks: [
        { name: 'postgres', check: async () => void (await prisma.$queryRaw`SELECT 1`) },
        {
          name: 'redis',
          check: async () => {
            if (redis.status === 'wait') await redis.connect();
            await redis.ping();
          },
        },
      ],
    }),
    { logger: false },
  );
  app.set('trust proxy', 1); // behind nginx: real client IP for rate limiting
  app.disable('x-powered-by');
  app.enableShutdownHooks();

  if (env.OPENAPI_ENABLED) {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Alfred API').setVersion('0.2.0').addBearerAuth().build(),
    );
    SwaggerModule.setup('docs', app, doc);
  }

  await app.listen(env.API_PORT, '0.0.0.0');
  log.info({ port: env.API_PORT }, 'api listening');

  const shutdown = async (sig: string) => {
    log.info({ sig }, 'shutting down');
    await app.close();
    await Promise.allSettled([prisma.$disconnect(), redis.quit(), usage.close(), gateway.close()]);
    process.exit(0);
  };
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => void shutdown(s));
}

bootstrap().catch((e) => {
  // Config errors list variable names only, never values.
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
