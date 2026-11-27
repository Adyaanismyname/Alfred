import type { InboundMessage } from './types.js';

/**
 * Canonical form of a WhatsApp identifier. Phone JIDs (`923001234567@c.us`, `...@s.whatsapp.net`, `...:12@...`)
 * and bare phone numbers all become `pn:<digits>`; hidden ids become `lid:<digits>`. Anything else is not an identity.
 */
export function canonicalId(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  const at = s.indexOf('@');
  if (at < 0) {
    const digits = s.replace(/[\s\-().+]/g, '');
    return /^\d{6,15}$/.test(digits) ? `pn:${digits}` : null;
  }
  const user = s.slice(0, at).split(':')[0]!; // strip the device suffix
  const server = s.slice(at + 1);
  if (!/^\d+$/.test(user)) return null;
  if (server === 'c.us' || server === 's.whatsapp.net') return `pn:${user}`;
  if (server === 'lid') return `lid:${user}`;
  return null;
}

/** `WHATSAPP_OWNER` is a comma-separated list of phone numbers and/or LIDs. At least one is required. */
export function parseAllowlist(csv: string): Set<string> {
  const out = new Set<string>();
  for (const part of csv.split(',')) {
    if (!part.trim()) continue;
    const id = canonicalId(part);
    if (!id) throw new Error(`WHATSAPP_OWNER: "${part.trim()}" is not a phone number or LID`);
    out.add(id);
  }
  if (out.size === 0) throw new Error('WHATSAPP_OWNER must list at least one phone number');
  return out;
}

export interface AuthConfig {
  /** Canonical ids of the owner. The only identities that may talk to Alfred. */
  allow: Set<string>;
  /** Alfred runs on the owner's own number and the "message yourself" chat is the interface. */
  selfChat: boolean;
  maxAgeMs: number;
}

export type Verdict =
  | { ok: true }
  | {
      ok: false;
      reason: 'group' | 'broadcast' | 'not_owner' | 'from_me' | 'own_echo' | 'too_old' | 'empty';
    };

/**
 * The single owner-only gate. Pure and deterministic; every message passes through it before anything is stored,
 * transcribed or shown to a model. Unknown senders and groups are dropped without a reply (a reply would confirm
 * that the number is a live bot).
 */
export function authorize(
  m: InboundMessage,
  cfg: AuthConfig,
  ctx: { now: number; sentIds: { has(id: string): boolean }; selfIds: ReadonlySet<string> },
): Verdict {
  if (m.isGroup || m.chatIds.some((c) => c.toLowerCase().endsWith('@g.us')))
    return { ok: false, reason: 'group' };
  if (m.isBroadcast) return { ok: false, reason: 'broadcast' };
  if (m.viaApi || ctx.sentIds.has(m.id)) return { ok: false, reason: 'own_echo' };
  const canon = m.chatIds.map(canonicalId).filter((c): c is string => c !== null);
  if (!canon.some((c) => cfg.allow.has(c))) return { ok: false, reason: 'not_owner' };
  if (m.fromMe) {
    const selfChat = canon.some((c) => ctx.selfIds.has(c));
    if (!cfg.selfChat || !selfChat) return { ok: false, reason: 'from_me' };
  }
  if (ctx.now - m.timestampMs > cfg.maxAgeMs) return { ok: false, reason: 'too_old' };
  if (!m.text?.trim() && !m.media) return { ok: false, reason: 'empty' };
  return { ok: true };
}
