import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ApprovalGrant } from '@alfred/contracts';
import { actionHash, canonicalJson } from './canonical.js';

export interface NonceStore {
  /** Atomically mark a nonce used. Returns false if it was already used. */
  consume(nonce: string, expiresAt: number): Promise<boolean>;
}

/** Process-local store. Postgres/Redis-backed store replaces it where grants cross processes (M2). */
export class InMemoryNonceStore implements NonceStore {
  private used = new Map<string, number>();
  async consume(nonce: string, expiresAt: number): Promise<boolean> {
    const now = Date.now();
    for (const [n, exp] of this.used) if (exp < now) this.used.delete(n);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expiresAt);
    return true;
  }
}

function sign(secret: string, g: Omit<ApprovalGrant, 'signature'>): string {
  return createHmac('sha256', secret).update(canonicalJson(g)).digest('hex');
}

export function issueGrant(
  secret: string,
  p: {
    tool: string;
    account: string;
    args: unknown;
    ttlMs: number;
    approvalId?: string;
    now?: number;
  },
): ApprovalGrant {
  const body = {
    approvalId: p.approvalId ?? randomUUID(),
    tool: p.tool,
    account: p.account,
    argsHash: actionHash({ tool: p.tool, account: p.account, args: p.args }),
    expiresAt: (p.now ?? Date.now()) + p.ttlMs,
    nonce: randomUUID(),
  };
  return { ...body, signature: sign(secret, body) };
}

export type GrantCheck =
  { ok: true } | { ok: false; reason: 'signature' | 'expired' | 'mismatch' | 'replayed' };

/** Verifies signature, expiry and exact action binding. Does NOT consume the nonce. */
export function verifyGrant(
  secret: string,
  grant: ApprovalGrant,
  action: { tool: string; account: string; args: unknown },
  now = Date.now(),
): GrantCheck {
  const { signature, ...body } = grant;
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return { ok: false, reason: 'signature' };
  if (grant.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (
    grant.tool !== action.tool ||
    grant.account !== action.account ||
    grant.argsHash !== actionHash(action)
  ) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}

/** Verify and atomically consume (single use). Used by the MCP server right before executing. */
export async function verifyAndConsumeGrant(
  secret: string,
  store: NonceStore,
  grant: ApprovalGrant,
  action: { tool: string; account: string; args: unknown },
  now = Date.now(),
): Promise<GrantCheck> {
  const c = verifyGrant(secret, grant, action, now);
  if (!c.ok) return c;
  return (await store.consume(grant.nonce, grant.expiresAt))
    ? c
    : { ok: false, reason: 'replayed' };
}
