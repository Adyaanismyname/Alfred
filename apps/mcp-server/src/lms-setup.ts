import { createHmac } from 'node:crypto';
import type { lmsEnv } from '@alfred/config';
import type { Prisma, PrismaClient } from '@alfred/database';
import {
  AccountService,
  ArtifactStore,
  CredentialCipher,
  type NotificationService,
} from '@alfred/integrations';
import { MoodleClient, MoodleSync, type TokenStore } from '@alfred/integrations/moodle';
import type { Logger } from '@alfred/observability';
import type { z } from 'zod';
import type { LmsToolDeps } from './tools/lms.js';

type LmsEnv = z.infer<typeof lmsEnv>;

export const lmsAuth = (e: LmsEnv) =>
  e.LMS_TOKEN ? { token: e.LMS_TOKEN } : { username: e.LMS_USERNAME!, password: e.LMS_PASSWORD! };

/** Identifies a credential set without storing it (keyed HMAC): lets a restart skip credentials already rejected. */
function fingerprint(e: LmsEnv): string {
  const key = e.CREDENTIAL_ENCRYPTION_KEY ?? 'alfred-lms';
  const material = e.LMS_TOKEN ?? `${e.LMS_USERNAME}\u0000${e.LMS_PASSWORD}`;
  return createHmac('sha256', key).update(material).digest('hex').slice(0, 32);
}

/**
 * The LMS integration as the MCP server runs it: one IntegrationAccount (provider MOODLE), the Moodle token sealed with
 * CREDENTIAL_ENCRYPTION_KEY, and a sync engine. Only this process ever holds LMS credentials or tokens.
 */
export async function createLms(
  prisma: PrismaClient,
  e: LmsEnv,
  o: {
    timezone: string;
    log: Logger;
    notifications?: NotificationService;
    fetch?: typeof fetch;
    artifacts?: ArtifactStore;
    outboundChanged?: (ms: number) => Promise<void>;
  },
): Promise<LmsToolDeps> {
  const base = new URL(e.LMS_BASE_URL);
  const fp = fingerprint(e);
  let account =
    (await prisma.integrationAccount.findUnique({
      where: { provider_externalId: { provider: 'MOODLE', externalId: base.host } },
    })) ??
    (await prisma.integrationAccount.create({
      data: {
        provider: 'MOODLE',
        label: base.host,
        externalId: base.host,
        scopes: ['read'],
        config: { baseUrl: base.origin },
      },
    }));
  const cfg = (account.config ?? {}) as Record<string, unknown>;
  const accounts = e.CREDENTIAL_ENCRYPTION_KEY
    ? new AccountService(
        prisma,
        CredentialCipher.fromEnv(e.CREDENTIAL_ENCRYPTION_KEY),
        o.notifications,
      )
    : undefined;

  // New credentials: forget the old token and any earlier rejection.
  if (cfg.credentials !== fp) {
    await prisma.encryptedCredential.deleteMany({ where: { accountId: account.id } });
    account = await prisma.integrationAccount.update({
      where: { id: account.id },
      data: {
        status: 'CONNECTED',
        authError: null,
        authErrorAt: null,
        config: { ...cfg, baseUrl: base.origin, credentials: fp } as Prisma.InputJsonValue,
      },
    });
  } else if (account.status === 'DISCONNECTED') {
    account = await prisma.integrationAccount.update({
      where: { id: account.id },
      data: { status: 'CONNECTED' },
    });
  }
  const id = account.id;
  const blocked =
    account.status === 'NEEDS_REAUTH'
      ? `${account.authError ?? 'the LMS rejected these credentials'}; update LMS_PASSWORD or LMS_TOKEN and redeploy`
      : undefined;

  const store: TokenStore | undefined =
    accounts && !e.LMS_TOKEN
      ? {
          load: async () => (await accounts.getSecret(id, 'api_token'))?.value,
          save: (t) => accounts.putSecret(id, 'api_token', t),
          clear: async () =>
            void (await prisma.encryptedCredential.deleteMany({
              where: { accountId: id, kind: 'api_token' },
            })),
        }
      : undefined;

  const client = new MoodleClient({
    baseUrl: base.origin,
    auth: lmsAuth(e),
    fetch: o.fetch,
    store,
    blocked,
    onAuthFailure: async (err) => {
      o.log.error(
        { code: err.code },
        'LMS rejected the configured credentials; no further sign-in attempts',
      );
      if (accounts) await accounts.markNeedsReauth(id, err.message);
      else
        await prisma.integrationAccount.update({
          where: { id },
          data: {
            status: 'NEEDS_REAUTH',
            authError: err.message.slice(0, 300),
            authErrorAt: new Date(),
          },
        });
    },
  });
  const sync = new MoodleSync(prisma, client, id, { log: (m, c) => o.log.info(c ?? {}, m) });
  return {
    prisma,
    accountId: id,
    client,
    sync,
    timezone: o.timezone,
    intervalMinutes: e.LMS_SYNC_INTERVAL_MINUTES,
    artifacts: o.artifacts ?? new ArtifactStore(prisma),
    outboundChanged: o.outboundChanged,
  };
}
