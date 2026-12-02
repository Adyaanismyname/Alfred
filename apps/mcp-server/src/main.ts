import { PROGRAMS } from '@alfred/cli';
import {
  baseEnv,
  cliClientEnv,
  codingEnv,
  embeddingsEnv,
  googleEnv,
  lmsEnv,
  mcpServerEnv,
  parseEnv,
} from '@alfred/config';
import {
  createPrisma,
  missingWakeupTriggers,
  notifyHub,
  NOTIFY_OUTBOUND,
  NOTIFY_SCHEDULE,
  PostgresNonceStore,
} from '@alfred/database';
import {
  AccountService,
  ArtifactStore,
  CredentialCipher,
  NotificationService,
} from '@alfred/integrations';
import {
  GmailApi,
  GoogleAccessTokens,
  GoogleOAuthService,
  GoogleTokenApiImpl,
} from '@alfred/integrations/google';
import { GitHubRepos, HttpCodingRunner } from '@alfred/integrations/coding';
import { MemoryService, OpenAiCompatibleEmbeddings } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { TaskService } from '@alfred/task-engine';
import { CliRegistry } from './cli/registry.js';
import { HttpCliRunner } from './cli/runner-client.js';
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
// Wake-ups from other processes (one LISTEN connection): scheduled-email changes, WhatsApp send outcomes.
const events = notifyHub(env.DATABASE_URL, [NOTIFY_SCHEDULE, NOTIFY_OUTBOUND], (e) =>
  log.warn({ err: String(e) }, 'LISTEN failed; reconnecting'),
);
void missingWakeupTriggers(prisma).then(
  (m) =>
    m.length &&
    log.error({ missing: m }, 'wake-up triggers missing: consumers fall back to reconciliation'),
  () => undefined,
);
// Every stored file goes through one store: size limit, quota and retention apply to all of them.
const artifacts = new ArtifactStore(prisma, {
  maxBytes: env.ARTIFACT_MAX_MB * 1024 * 1024,
  quotaBytes: env.ARTIFACT_QUOTA_MB * 1024 * 1024,
  retentionDays: env.ARTIFACT_RETENTION_DAYS,
});
// shortcut: expired downloads are deleted at startup and on each new download, not at the exact expiry minute;
// add a wakeable() on the earliest expiresAt if retention ever has to be exact.
void artifacts.cleanup().catch((e) => log.warn({ err: String(e) }, 'artifact cleanup failed'));
const outboundChanged = (ms: number) => events.next(NOTIFY_OUTBOUND, ms);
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
    artifacts,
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
  events.on(NOTIFY_SCHEDULE, () => sender?.wake());
}

// LMS (Moodle, read-only): on only with LMS_ENABLED=true. The worker schedules syncs through the lms_refresh tool.
const lms = lmsCfg.LMS_ENABLED
  ? await createLms(prisma, lmsCfg, {
      timezone: env.USER_TIMEZONE,
      log,
      notifications: new NotificationService(prisma, { defaultTimezone: env.USER_TIMEZONE }),
      artifacts,
      outboundChanged,
    })
  : undefined;

// Command-line programs (GitHub CLI): run only in the isolated cli-runner, which alone holds GH_TOKEN.
const cliCfg = parseEnv(cliClientEnv);
let cli: Parameters<typeof createMcpHttpServer>[0]['cli'];
if (cliCfg.CLI_ENABLED) {
  const runner = new HttpCliRunner(cliCfg.CLI_RUNNER_URL, cliCfg.CLI_RUNNER_TOKEN!);
  const registry = new CliRegistry(prisma, runner, PROGRAMS, log);
  // Build or refresh the command docs in the background; the tools also re-check lazily.
  void registry.ensureFresh().catch((e) => log.warn({ err: String(e) }, 'cli docs sync failed'));
  cli = { prisma, registry, runner, programs: PROGRAMS, allowWrites: cliCfg.CLI_ALLOW_WRITES, log };
}

// Coding tasks (docs/CODING.md): Claude Code runs in the isolated coding-runner. This process queues turns, reads
// their records and, after the owner approves, publishes a branch with CODING_GITHUB_TOKEN (never given to Claude).
const codingCfg = parseEnv(codingEnv);
const coding: Parameters<typeof createMcpHttpServer>[0]['coding'] = codingCfg.CODING_ENABLED
  ? {
      prisma,
      tasks: new TaskService(prisma),
      runner: new HttpCodingRunner(codingCfg.CODING_RUNNER_URL, codingCfg.CODING_RUNNER_TOKEN!),
      github: codingCfg.CODING_GITHUB_TOKEN
        ? new GitHubRepos(codingCfg.CODING_GITHUB_TOKEN)
        : undefined,
      repos: codingCfg.CODING_REPOS,
      timezone: env.USER_TIMEZONE,
      artifacts,
      outboundChanged,
    }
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
  cli,
  coding,
  assistant: {
    prisma,
    timezone: env.USER_TIMEZONE,
    outboundChanged,
    artifacts,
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
      cli: Boolean(cli),
      coding: Boolean(coding),
      pullRequests: Boolean(coding?.github),
    },
    'mcp server listening (private network only)',
  ),
);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    log.info({ sig }, 'shutting down');
    sender?.stop();
    void events.close();
    s.close()
      .then(() => prisma.$disconnect())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  });
}
