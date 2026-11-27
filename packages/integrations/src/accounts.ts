import type {
  IntegrationAccount,
  IntegrationProvider,
  Prisma,
  PrismaClient,
} from '@alfred/database';
import type { CredentialCipher } from './crypto.js';
import type { NotificationService } from './notifications.js';

export type CredentialKind =
  'oauth_refresh_token' | 'oauth_access_token' | 'api_token' | 'browser_state';

export class AccountError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'needs_reauth'
      | 'disconnected'
      | 'ambiguous'
      | 'wrong_provider'
      | 'missing_credential',
    message: string,
  ) {
    super(message);
    this.name = 'AccountError';
  }
}

/** Raised by provider adapters when the stored credential no longer works and a human must sign in again. */
export class AuthExpiredError extends Error {
  constructor(message = 'authentication expired') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export interface AccountView {
  id: string;
  provider: IntegrationProvider;
  label: string;
  status: IntegrationAccount['status'];
  scopes: string[];
  authError: string | null;
  connectedAt: Date;
  lastSyncAt: Date | null;
  lastSuccessAt: Date | null;
}

const view = (a: IntegrationAccount): AccountView => ({
  id: a.id,
  provider: a.provider,
  label: a.label,
  status: a.status,
  scopes: a.scopes,
  authError: a.authError,
  connectedAt: a.connectedAt,
  lastSyncAt: a.lastSyncAt,
  lastSuccessAt: a.lastSuccessAt,
});

export class AccountService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly cipher: CredentialCipher,
    private readonly notifications?: NotificationService,
  ) {}

  async upsert(a: {
    userId: string;
    provider: IntegrationProvider;
    label: string;
    externalId: string;
    scopes: string[];
    config?: Prisma.InputJsonValue;
  }): Promise<IntegrationAccount> {
    return this.prisma.integrationAccount.upsert({
      where: {
        userId_provider_externalId: {
          userId: a.userId,
          provider: a.provider,
          externalId: a.externalId,
        },
      },
      create: { ...a },
      update: {
        label: a.label,
        scopes: a.scopes,
        config: a.config,
        status: 'CONNECTED',
        authError: null,
        authErrorAt: null,
      },
    });
  }

  async putSecret(accountId: string, kind: CredentialKind, plaintext: string, expiresAt?: Date) {
    const s = this.cipher.seal(plaintext, `${accountId}:${kind}`);
    // Prisma `Bytes` wants Uint8Array<ArrayBuffer>, which a Node Buffer is not typed as.
    const data = {
      ciphertext: new Uint8Array(s.ciphertext),
      iv: new Uint8Array(s.iv),
      tag: new Uint8Array(s.tag),
      keyVersion: s.keyVersion,
      expiresAt: expiresAt ?? null,
    };
    await this.prisma.encryptedCredential.upsert({
      where: { accountId_kind: { accountId, kind } },
      create: { accountId, kind, ...data },
      update: data,
    });
  }

  /** Decrypts a secret. Returns undefined if none is stored; throws if the ciphertext was tampered with. */
  async getSecret(
    accountId: string,
    kind: CredentialKind,
  ): Promise<{ value: string; expiresAt: Date | null } | undefined> {
    const row = await this.prisma.encryptedCredential.findUnique({
      where: { accountId_kind: { accountId, kind } },
    });
    if (!row) return undefined;
    return {
      value: this.cipher.open(
        {
          ciphertext: Buffer.from(row.ciphertext),
          iv: Buffer.from(row.iv),
          tag: Buffer.from(row.tag),
          keyVersion: row.keyVersion,
        },
        `${accountId}:${kind}`,
      ),
      expiresAt: row.expiresAt,
    };
  }

  async list(userId: string): Promise<AccountView[]> {
    return (
      await this.prisma.integrationAccount.findMany({
        where: { userId, status: { not: 'DISCONNECTED' } },
        orderBy: { connectedAt: 'asc' },
      })
    ).map(view);
  }

  /**
   * Find the account an action targets. `labelOrId` may be omitted only when exactly one candidate exists.
   * Anything not CONNECTED is refused with a specific reason instead of failing later with an opaque API error.
   */
  async resolve(
    userId: string,
    provider: IntegrationProvider | IntegrationProvider[],
    labelOrId?: string,
  ): Promise<IntegrationAccount> {
    const providers = Array.isArray(provider) ? provider : [provider];
    const all = await this.prisma.integrationAccount.findMany({
      where: { userId, provider: { in: providers }, status: { not: 'DISCONNECTED' } },
    });
    const matches = labelOrId
      ? all.filter((a) => a.label === labelOrId || a.id === labelOrId)
      : all;
    if (matches.length === 0)
      throw new AccountError(
        'not_found',
        labelOrId
          ? `no connected account "${labelOrId}"`
          : `no ${providers.join('/')} account is connected`,
      );
    if (matches.length > 1)
      throw new AccountError(
        'ambiguous',
        `several accounts match; pass one of: ${matches.map((a) => a.label).join(', ')}`,
      );
    const a = matches[0]!;
    if (a.status === 'NEEDS_REAUTH')
      throw new AccountError(
        'needs_reauth',
        `account "${a.label}" needs to be reconnected: ${a.authError ?? 'authentication expired'}`,
      );
    if (a.status !== 'CONNECTED')
      throw new AccountError('disconnected', `account "${a.label}" is ${a.status.toLowerCase()}`);
    return a;
  }

  /** Records that a human must sign in again, pauses sync, and announces it once per failure. */
  async markNeedsReauth(accountId: string, reason: string) {
    const a = await this.prisma.integrationAccount.update({
      where: { id: accountId },
      data: { status: 'NEEDS_REAUTH', authError: reason.slice(0, 300), authErrorAt: new Date() },
    });
    await this.notifications?.notify({
      userId: a.userId,
      kind: 'integration.auth_expired',
      dedupeKey: `auth:${a.id}:${a.authErrorAt!.toISOString()}`,
      title: `Reconnect ${a.label}`,
      body: `Alfred lost access to ${a.label} (${a.provider.toLowerCase()}). Syncing is paused until you sign in again. ${reason}`.slice(
        0,
        500,
      ),
      data: { accountId: a.id, provider: a.provider },
      urgent: true,
    });
  }

  async recordSync(accountId: string, ok: boolean) {
    const now = new Date();
    await this.prisma.integrationAccount.update({
      where: { id: accountId },
      data: { lastSyncAt: now, ...(ok ? { lastSuccessAt: now } : {}) },
    });
  }

  /** Remove every stored secret and mark the account disconnected. Revoke at the provider first. */
  async disconnect(accountId: string) {
    await this.prisma.$transaction([
      this.prisma.encryptedCredential.deleteMany({ where: { accountId } }),
      this.prisma.integrationAccount.update({
        where: { id: accountId },
        data: { status: 'DISCONNECTED' },
      }),
    ]);
  }
}
