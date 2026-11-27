import type { EmailCategory, RuleKind } from '@alfred/database';
import type { MessageMeta } from './gmail-parse.js';

export interface Rule {
  kind: RuleKind;
  pattern: string;
  category: EmailCategory;
  boost: number;
  enabled?: boolean;
}

export interface Classification {
  category: EmailCategory;
  score: number;
  matchedRule: string | null;
}

export interface ClassifyOptions {
  rules: Rule[];
  /** e.g. ["nust.edu.pk"]: mail from these domains is treated as academic. */
  academicDomains?: string[];
}

const ACADEMIC_WORDS =
  /\b(assignment|quiz|midterm|final exam|lecture|syllabus|grade|grades|marks|deadline|submission|lab report|semester|thesis|supervisor|viva)\b/i;
const ACTION_WORDS =
  /\b(action required|please (respond|reply|confirm|review|approve|submit|send)|urgent|asap|by (eod|tomorrow|tonight|friday|monday)|reminder:|due (today|tomorrow)|response needed|waiting for your)\b/i;
const PROMO_LABELS = [
  'CATEGORY_PROMOTIONS',
  'CATEGORY_SOCIAL',
  'CATEGORY_FORUMS',
  'CATEGORY_UPDATES',
];

export function ruleMatches(r: Rule, m: Pick<MessageMeta, 'from' | 'subject'>): boolean {
  const p = r.pattern.trim().toLowerCase();
  if (!p) return false;
  switch (r.kind) {
    case 'SENDER':
      return m.from.address === p;
    case 'DOMAIN':
      return m.from.address.endsWith('@' + p) || m.from.address.endsWith('.' + p);
    case 'SUBJECT_CONTAINS':
      return m.subject.toLowerCase().includes(p);
  }
}

/**
 * Deterministic classification. Order matters and is the documented contract:
 *  1. the user's own rules (highest boost wins) - "emails from my supervisor are important"
 *  2. bulk/promotional signals (Gmail category labels, List-Unsubscribe)
 *  3. academic sender domain / vocabulary
 *  4. requests for action
 *  5. Gmail's own IMPORTANT label
 *  6. everything else is routine
 * No LLM is involved, so it is free, instant, reproducible, and cannot be steered by email content
 * beyond these fixed patterns.
 */
export function classify(m: MessageMeta, o: ClassifyOptions): Classification {
  const hits = o.rules
    .filter((r) => r.enabled !== false && ruleMatches(r, m))
    .sort((a, b) => b.boost - a.boost);
  if (hits[0])
    return {
      category: hits[0].category,
      score: Math.min(100, 50 + hits[0].boost),
      matchedRule: `${hits[0].kind}:${hits[0].pattern}`,
    };

  if (m.labelIds.some((l) => PROMO_LABELS.includes(l)) || m.hasListUnsubscribe)
    return { category: 'PROMOTIONAL', score: 5, matchedRule: null };

  const domain = m.from.address.split('@')[1] ?? '';
  const academicSender = (o.academicDomains ?? []).some(
    (d) => domain === d || domain.endsWith('.' + d),
  );
  const subjectAndSnippet = `${m.subject}\n${m.snippet}`;
  if (academicSender || ACADEMIC_WORDS.test(m.subject)) {
    return {
      category: 'ACADEMIC',
      score: academicSender ? 70 : 55,
      matchedRule: academicSender ? `ACADEMIC_DOMAIN:${domain}` : null,
    };
  }
  if (ACTION_WORDS.test(subjectAndSnippet))
    return { category: 'ACTION_REQUIRED', score: 65, matchedRule: null };
  if (m.labelIds.includes('IMPORTANT'))
    return { category: 'IMPORTANT', score: 60, matchedRule: null };
  return { category: 'ROUTINE', score: 20, matchedRule: null };
}

/** Categories that deserve a notification when a new unread message arrives. */
export const NOTIFY_CATEGORIES: EmailCategory[] = ['IMPORTANT', 'ACTION_REQUIRED', 'ACADEMIC'];
