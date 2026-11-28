import { createServer } from 'node:http';
import { approvalEnv, baseEnv, databaseEnv, parseEnv, whatsappEnv } from '@alfred/config';
import {
  createPrisma,
  listen,
  missingWakeupTriggers,
  NOTIFY_NOTIFICATIONS,
  NOTIFY_OUTBOUND,
  NOTIFY_RUNS,
} from '@alfred/database';
import { CredentialCipher, NotificationDispatcher } from '@alfred/integrations';
import { createLogger } from '@alfred/observability';
import { ApprovalService, RunService, TaskService } from '@alfred/task-engine';
import {
  BaileysTransport,
  canonicalId,
  GroqMedia,
  parseAllowlist,
  WahaTransport,
  WhatsAppChannel,
  type WhatsAppTransport,
} from '@alfred/whatsapp';

const env = parseEnv(
  baseEnv.extend(databaseEnv.shape).extend(approvalEnv.shape).extend(whatsappEnv.shape),
);
const log = createLogger({ service: 'whatsapp', level: env.LOG_LEVEL });

async function alert(message: string): Promise<void> {
  log.error({ alert: message }, 'ALERT');
  if (!env.ALERT_WEBHOOK_URL) return;
  await fetch(env.ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { title: 'Alfred', priority: 'high', 'content-type': 'text/plain' },
    body: message,
    signal: AbortSignal.timeout(10_000),
  }).catch((e) => log.warn({ err: String(e) }, 'alert webhook failed'));
}

async function main() {
  if (env.WHATSAPP_PROVIDER === 'none') {
    log.warn(
      'WHATSAPP_PROVIDER is "none": the WhatsApp channel is disabled. See docs/WHATSAPP.md to enable it.',
    );
    return;
  }
  if (env.WHATSAPP_ACCEPT_UNOFFICIAL_RISK !== 'yes')
    throw new Error(
      'WhatsApp is an unofficial integration that can get the linked account restricted or banned. Read docs/WHATSAPP.md, then set WHATSAPP_ACCEPT_UNOFFICIAL_RISK=yes to enable it.',
    );
  if (!env.WHATSAPP_OWNER) throw new Error('WHATSAPP_OWNER (your phone number) is required');
  const phone = [...parseAllowlist(env.WHATSAPP_OWNER)].find((c) => c.startsWith('pn:'))?.slice(3);
  if (!phone)
    throw new Error('WHATSAPP_OWNER must include at least one phone number (not only a LID)');

  const prisma = createPrisma(env.DATABASE_URL);
  const tasks = new TaskService(prisma);
  const runs = new RunService(prisma, tasks);
  const approvals = new ApprovalService(prisma, tasks, {
    secret: env.APPROVAL_SIGNING_SECRET,
    approvalTtlMs: env.APPROVAL_TTL_HOURS * 3600_000,
    grantTtlMs: env.APPROVAL_GRANT_TTL_MINUTES * 60_000,
  });
  const media = env.GROQ_API_KEY
    ? new GroqMedia({
        apiKey: env.GROQ_API_KEY,
        sttModel: env.GROQ_STT_MODEL,
        sttLanguage: env.GROQ_STT_LANGUAGE,
        ttsModel: env.GROQ_TTS_MODEL,
        ttsVoice: env.GROQ_TTS_VOICE,
        visionModel: env.GROQ_VISION_MODEL,
      })
    : undefined;
  log.info(
    {
      stt: media?.canTranscribe ?? false,
      tts: media?.canSpeak ?? false,
      vision: media?.canSee ?? false,
    },
    'media capabilities',
  );

  let waha: WahaTransport | undefined;
  let transport: WhatsAppTransport;
  if (env.WHATSAPP_PROVIDER === 'waha') {
    if (!env.WAHA_API_KEY || !env.WHATSAPP_HOOK_HMAC_KEY)
      throw new Error('WAHA needs WAHA_API_KEY and WHATSAPP_HOOK_HMAC_KEY');
    transport = waha = new WahaTransport({
      baseUrl: env.WAHA_URL,
      apiKey: env.WAHA_API_KEY,
      session: env.WAHA_SESSION,
      hmacKey: env.WHATSAPP_HOOK_HMAC_KEY,
      log,
    });
  } else {
    if (!env.CREDENTIAL_ENCRYPTION_KEY)
      throw new Error('Baileys needs CREDENTIAL_ENCRYPTION_KEY (openssl rand -base64 32)');
    transport = new BaileysTransport({
      prisma,
      cipher: CredentialCipher.fromEnv(env.CREDENTIAL_ENCRYPTION_KEY),
      log,
    });
  }

  const channel = new WhatsAppChannel(
    { prisma, transport, runs, approvals, media, log, onAlert: alert },
    {
      owner: env.WHATSAPP_OWNER,
      selfChat: env.WHATSAPP_SELF_CHAT === 'true',
      discovery: env.WHATSAPP_DISCOVERY === 'true',
      quietMs: env.WHATSAPP_QUIET_MS,
      maxAgeMinutes: env.WHATSAPP_MAX_MESSAGE_AGE_MINUTES,
      voiceReplies: env.WHATSAPP_VOICE_REPLIES,
      allowVoiceApproval: env.WHATSAPP_ALLOW_VOICE_APPROVAL === 'true',
      timezone: env.USER_TIMEZONE,
    },
    phone,
  );
  const dispatcher = new NotificationDispatcher(prisma, [channel.notificationChannel()], {
    onError: (m, c) => log.warn(c, m),
  });

  // Private HTTP surface: health and (WAHA only) the signed webhook. Never published on a public port.
  const http = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz')
      return void prisma.$queryRaw`SELECT 1`.then(
        () => res.writeHead(200).end(transport.link().state),
        () => res.writeHead(503).end('db unavailable'),
      );
    if (waha && req.method === 'POST' && req.url === '/webhook/waha') {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 2_000_000) req.destroy();
        else chunks.push(c);
      });
      req.on('end', () => {
        waha.handleWebhook(Buffer.concat(chunks), req.headers).then(
          (status) => res.writeHead(status).end(),
          () => res.writeHead(500).end(),
        );
      });
      return;
    }
    res.writeHead(404).end();
  }).listen(env.WHATSAPP_WEBHOOK_PORT, '0.0.0.0');

  void missingWakeupTriggers(prisma).then(
    (m) =>
      m.length &&
      log.error({ missing: m }, 'wake-up triggers missing: consumers fall back to reconciliation'),
    () => undefined,
  );
  await channel.start();
  dispatcher.start();
  // Everything this process reacts to from other processes arrives as a NOTIFY; nothing here polls.
  const wakeups = listen(
    env.DATABASE_URL,
    [NOTIFY_RUNS, NOTIFY_NOTIFICATIONS, NOTIFY_OUTBOUND],
    (ch) =>
      ch === NOTIFY_RUNS
        ? channel.settler.wake()
        : ch === NOTIFY_NOTIFICATIONS
          ? dispatcher.wake()
          : channel.outbox.kick(),
    (e) => log.warn({ err: String(e) }, 'LISTEN failed; reconnecting'),
  );
  log.info(
    { provider: transport.name, owners: canonicalId(phone) ? 1 : 0 },
    'whatsapp channel started',
  );

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig }, 'stopping');
    dispatcher.stop();
    await wakeups.close();
    http.close();
    await channel.stop();
    await prisma.$disconnect();
    process.exit(0);
  };
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => void shutdown(s));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
