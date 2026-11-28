import { baseEnv, embeddingsEnv, googleEnv, lmsEnv, mcpServerEnv, parseEnv } from '@alfred/config';
import { createPrisma, PostgresNonceStore } from '@alfred/database';
import { AccountService, CredentialCipher, NotificationService } from '@alfred/integrations';
import {
  GmailApi,
  GoogleAccessTokens,
  GoogleOAuthService,
  GoogleTokenApiImpl,
} from '@alfred/integrations/google';
import { MemoryService, OpenAiCompatibleEmbeddings } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { createLms } from './lms-setup.js';
import { createMcpHttpServer } from './server.js';
import { ScheduledEmailSender } from './tools/gmail.js';

const env = parseEnv(baseEnv.extend(mcpServerEnv.shape));
const emb = parseEnv(embeddingsEnv);
const g = parseEnv(googleEnv);
const lmsCfg = parseEnv(lmsEnv);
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

// Gmail: on only when Google OAuth is configured (env validation guarantees all-or-nothing).
let google: Parameters<typeof createMcpHttpServer>[0]['google'];
let sender: ScheduledEmailSender | undefined;
if (g.GOOGLE_CLIENT_ID) {
  const notifications = new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE });
  const accounts = new AccountService(
    prisma,
    CredentialCipher.fromEnv(g.CREDENTIAL_ENCRYPTION_KEY!),
    notifications,
  );
  const tokenApi = new GoogleTokenApiImpl({
    clientId: g.GOOGLE_CLIENT_ID,
    clientSecret: g.GOOGLE_CLIENT_SECRET!,
    redirectUri: g.GOOGLE_REDIRECT_URI!,
  });
  const tokens = new GoogleAccessTokens(accounts, tokenApi);
  const tools = {
    prisma,
    accounts,
    gmail: (accountId: string) => new GmailApi(() => tokens.get(accountId)),
    timezone: env.USER_TIMEZONE,
  };
  google = {
    tools,
    oauth: new GoogleOAuthService(
      prisma,
      CredentialCipher.fromEnv(g.CREDENTIAL_ENCRYPTION_KEY!),
      accounts,
      tokenApi,
    ),
  };
  sender = new ScheduledEmailSender({ ...tools, notifications, log });
  sender.start();
}

// LMS (Moodle, read-only): on only with LMS_ENABLED=true. The worker schedules syncs through the lms_refresh tool.
const lms = lmsCfg.LMS_ENABLED
  ? await createLms(prisma, lmsCfg, {
      timezone: env.USER_TIMEZONE,
      log,
      notifications: new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE }),
    })
  : undefined;

const s = createMcpHttpServer({
  authToken: env.MCP_AUTH_TOKEN,
  approvalSecret: env.APPROVAL_SIGNING_SECRET,
  allowedHosts: env.MCP_ALLOWED_HOSTS,
  defaultTimezone: env.USER_TIMEZONE,
  log,
  nonces: new PostgresNonceStore(prisma), // replay protection survives restarts
  memory: { memory },
  demoTools: env.ENABLE_DEMO_TOOLS,
  google,
  lms,
  assistant: {
    prisma,
    timezone: env.USER_TIMEZONE,
    thirdParty: env.WHATSAPP_ALLOW_THIRD_PARTY
      ? { dailyLimit: env.WHATSAPP_THIRD_PARTY_DAILY_LIMIT }
      : undefined,
  },
});

s.http.listen(env.MCP_PORT, '0.0.0.0', () =>
  log.info(
    {
      port: env.MCP_PORT,
      semanticSearch: Boolean(embedder),
      gmail: Boolean(google),
      lms: Boolean(lms),
    },
    'mcp server listening (private network only)',
  ),
);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    log.info({ sig }, 'shutting down');
    sender?.stop();
    s.close()
      .then(() => prisma.$disconnect())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  });
}
