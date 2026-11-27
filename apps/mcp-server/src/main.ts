import { baseEnv, embeddingsEnv, mcpServerEnv, parseEnv } from '@alfred/config';
import { createPrisma, ensureOwnerUser, PostgresNonceStore } from '@alfred/database';
import { MemoryService, OpenAiCompatibleEmbeddings } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { createMcpHttpServer } from './server.js';

const env = parseEnv(baseEnv.extend(mcpServerEnv.shape));
const emb = parseEnv(embeddingsEnv);
const log = createLogger({ service: 'mcp-server', level: env.LOG_LEVEL });

const prisma = createPrisma(env.DATABASE_URL);
const embedder = emb.EMBEDDINGS_BASE_URL
  ? new OpenAiCompatibleEmbeddings({
      baseUrl: emb.EMBEDDINGS_BASE_URL,
      apiKey: emb.EMBEDDINGS_API_KEY,
      model: emb.EMBEDDINGS_MODEL!,
    })
  : undefined;
const memory = new MemoryService(prisma, { embedder, onWarn: (m, c) => log.warn(c, m) });
let ownerId: Promise<string> | undefined;

const s = createMcpHttpServer({
  authToken: env.MCP_AUTH_TOKEN,
  approvalSecret: env.APPROVAL_SIGNING_SECRET,
  allowedHosts: env.MCP_ALLOWED_HOSTS,
  defaultTimezone: env.USER_TIMEZONE,
  log,
  nonces: new PostgresNonceStore(prisma), // replay protection survives restarts
  memory: {
    memory,
    ownerId: () =>
      (ownerId ??= ensureOwnerUser(prisma, { timezone: env.USER_TIMEZONE }).then((u) => u.id)),
  },
});

s.http.listen(env.MCP_PORT, '0.0.0.0', () =>
  log.info(
    { port: env.MCP_PORT, semanticSearch: Boolean(embedder) },
    'mcp server listening (private network only)',
  ),
);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    log.info({ sig }, 'shutting down');
    s.close()
      .then(() => prisma.$disconnect())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  });
}
