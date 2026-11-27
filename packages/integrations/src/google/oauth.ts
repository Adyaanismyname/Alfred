import { createHash, randomBytes } from 'node:crypto';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import type { PrismaClient } from '@alfred/database';
import type { AccountService } from '../accounts.js';
import { AuthExpiredError } from '../accounts.js';
import type { CredentialCipher } from '../crypto.js';

export type GoogleFeature =
  'gmail_read' | 'gmail_compose' | 'gmail_modify' | 'calendar_read' | 'calendar_write';
export const ALL_FEATURES: GoogleFeature[] = [
  'gmail_read',
  'gmail_compose',
  'gmail_modify',
  'calendar_read',
  'calendar_write',
];

/** Minimum scopes per feature. Only what the user enables is ever requested. */
export const FEATURE_SCOPES: Record<GoogleFeature, string[]> = {
  gmail_read: ['https://www.googleapis.com/auth/gmail.readonly'],
  gmail_compose: ['https://www.googleapis.com/auth/gmail.compose'], // drafts + send
  gmail_modify: ['https://www.googleapis.com/auth/gmail.modify'], // labels / archive
  calendar_read: ['https://www.googleapis.com/auth/calendar.readonly'],
  calendar_write: ['https://www.googleapis.com/auth/calendar.events'],
};
const IDENTITY_SCOPES = ['openid', 'email'];

export function scopesFor(features: GoogleFeature[]): string[] {
  return [...new Set([...IDENTITY_SCOPES, ...features.flatMap((f) => FEATURE_SCOPES[f])])];
}
/** Which features the granted scopes actually cover (users can untick boxes on the consent screen). */
export function featuresFromScopes(scopes: string[]): GoogleFeature[] {
  return ALL_FEATURES.filter((f) => FEATURE_SCOPES[f].every((s) => scopes.includes(s)));
}

export interface TokenSet {
  accessToken: string;
  expiresAt: Date;
}

/** The slice of Google's OAuth we depend on. The real one wraps google-auth-library; tests use a fake. */
export interface GoogleTokenApi {
  authUrl(p: { state: string; codeChallenge: string; scopes: string[] }): string;
  exchange(p: {
    code: string;
    codeVerifier: string;
  }): Promise<
    TokenSet & { refreshToken?: string; scopes: string[]; identity: { sub: string; email: string } }
  >;
  /** Throws AuthExpiredError when the refresh token is dead (revoked, expired, password change...). */
  refresh(refreshToken: string): Promise<TokenSet>;
  revoke(token: string): Promise<void>;
}

export interface GoogleClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class GoogleTokenApiImpl implements GoogleTokenApi {
  constructor(private readonly c: GoogleClientConfig) {}
  private client() {
    return new OAuth2Client({
      clientId: this.c.clientId,
      clientSecret: this.c.clientSecret,
      redirectUri: this.c.redirectUri,
    });
  }

  authUrl(p: { state: string; codeChallenge: string; scopes: string[] }): string {
    return this.client().generateAuthUrl({
      access_type: 'offline', // we need a refresh token
      prompt: 'consent', // guarantees a refresh token on reconnect
      scope: p.scopes,
      state: p.state,
      code_challenge: p.codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
      include_granted_scopes: false,
    });
  }

  async exchange(p: { code: string; codeVerifier: string }) {
    const c = this.client();
    const { tokens } = await c.getToken({ code: p.code, codeVerifier: p.codeVerifier });
    if (!tokens.access_token || !tokens.id_token)
      throw new Error('Google did not return the expected tokens');
    const ticket = await c.verifyIdToken({ idToken: tokens.id_token, audience: this.c.clientId });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email || payload.email_verified === false)
      throw new Error('Google identity could not be verified');
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? undefined,
      expiresAt: new Date(tokens.expiry_date ?? Date.now() + 3300_000),
      scopes: (tokens.scope ?? '').split(' ').filter(Boolean),
      identity: { sub: payload.sub, email: payload.email },
    };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    const c = this.client();
    c.setCredentials({ refresh_token: refreshToken });
    try {
      const { credentials } = await c.refreshAccessToken();
      if (!credentials.access_token) throw new Error('no access token returned');
      return {
        accessToken: credentials.access_token,
        expiresAt: new Date(credentials.expiry_date ?? Date.now() + 3300_000),
      };
    } catch (e) {
      const err = e as { response?: { data?: { error?: string } }; message?: string };
      if (err.response?.data?.error === 'invalid_grant' || /invalid_grant/.test(err.message ?? ''))
        throw new AuthExpiredError('Google refresh token is no longer valid');
      throw e;
    }
  }

  async revoke(token: string): Promise<void> {
    await this.client().revokeToken(token);
  }
}

const b64url = (b: Buffer) => b.toString('base64url');

export class GoogleOAuthService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly cipher: CredentialCipher,
    private readonly accounts: AccountService,
    private readonly api: GoogleTokenApi,
    private readonly o: { stateTtlMs?: number } = {},
  ) {}

  /** Step 1: create a single-use `state` + PKCE pair and return the consent URL. */
  async start(userId: string, features: GoogleFeature[]): Promise<{ url: string }> {
    if (features.length === 0) throw new Error('select at least one feature');
    const state = b64url(randomBytes(32));
    const verifier = b64url(randomBytes(48));
    await this.prisma.oAuthState.create({
      data: {
        state,
        userId,
        provider: 'GOOGLE',
        features,
        sealedVerifier: this.cipher.sealToString(verifier, `oauth:${state}`),
        expiresAt: new Date(Date.now() + (this.o.stateTtlMs ?? 10 * 60_000)),
      },
    });
    const codeChallenge = b64url(createHash('sha256').update(verifier).digest());
    return { url: this.api.authUrl({ state, codeChallenge, scopes: scopesFor(features) }) };
  }

  /**
   * Step 2 (the redirect back from Google). The state is the only proof the browser belongs to the
   * person who started the flow, so it is consumed atomically and can never be replayed.
   */
  async complete(state: string, code: string) {
    const claimed = await this.prisma.oAuthState.updateMany({
      where: { state, usedAt: null, expiresAt: { gt: new Date() }, provider: 'GOOGLE' },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error('invalid or expired state');
    const row = await this.prisma.oAuthState.findUniqueOrThrow({ where: { state } });
    const verifier = this.cipher.openFromString(row.sealedVerifier, `oauth:${state}`);

    const t = await this.api.exchange({ code, codeVerifier: verifier });
    const granted = featuresFromScopes(t.scopes);
    if (granted.length === 0) throw new Error('none of the requested permissions were granted');
    if (!t.refreshToken)
      throw new Error(
        'Google returned no refresh token; revoke Alfred in your Google account and reconnect',
      );

    const account = await this.accounts.upsert({
      userId: row.userId,
      provider: 'GOOGLE',
      label: t.identity.email,
      externalId: t.identity.sub,
      scopes: t.scopes,
      config: { features: granted },
    });
    await this.accounts.putSecret(account.id, 'oauth_refresh_token', t.refreshToken);
    await this.accounts.putSecret(account.id, 'oauth_access_token', t.accessToken, t.expiresAt);
    return { accountId: account.id, label: account.label, features: granted };
  }

  /** Revoke at Google (best effort) and delete every stored secret. */
  async disconnect(accountId: string) {
    const refresh = await this.accounts.getSecret(accountId, 'oauth_refresh_token');
    let revoked = false;
    if (refresh) {
      try {
        await this.api.revoke(refresh.value);
        revoked = true;
      } catch {
        /* already revoked or Google unreachable: we still delete our copy */
      }
    }
    await this.accounts.disconnect(accountId);
    return { revoked };
  }
}

/** Hands out valid access tokens, refreshing (and persisting) when needed. */
export class GoogleAccessTokens {
  private readonly inflight = new Map<string, Promise<string>>();
  constructor(
    private readonly accounts: AccountService,
    private readonly api: GoogleTokenApi,
  ) {}

  get(accountId: string): Promise<string> {
    let p = this.inflight.get(accountId);
    if (!p) {
      p = this.load(accountId).finally(() => this.inflight.delete(accountId));
      this.inflight.set(accountId, p); // concurrent callers share one refresh
    }
    return p;
  }

  private async load(accountId: string): Promise<string> {
    const cached = await this.accounts.getSecret(accountId, 'oauth_access_token');
    if (cached?.expiresAt && cached.expiresAt.getTime() - Date.now() > 60_000) return cached.value;
    const refresh = await this.accounts.getSecret(accountId, 'oauth_refresh_token');
    if (!refresh) {
      await this.accounts.markNeedsReauth(accountId, 'no refresh token stored');
      throw new AuthExpiredError('no refresh token stored');
    }
    try {
      const t = await this.api.refresh(refresh.value);
      await this.accounts.putSecret(accountId, 'oauth_access_token', t.accessToken, t.expiresAt);
      return t.accessToken;
    } catch (e) {
      if (e instanceof AuthExpiredError) await this.accounts.markNeedsReauth(accountId, e.message);
      throw e;
    }
  }
}
