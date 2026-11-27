/**
 * Natural-language yes/no for pending approvals, decided by plain deterministic code, never by a model:
 * an approval authorises a real-world action, so a misread must fail closed. Only messages that consist
 * ENTIRELY of agreement or refusal ("yes", "go ahead", "no, don't send it", "approve the second one") match.
 * "yes but change the subject", "I think so" or anything unrecognised returns null and is treated as a normal message.
 */
export type Scope = { kind: 'only' } | { kind: 'all' } | { kind: 'index'; n: number };
export interface ApprovalIntent {
  decision: 'approve' | 'reject';
  scope: Scope;
}

const POSITIVE = [
  'yes',
  'yep',
  'yeah',
  'yup',
  'y',
  'ok',
  'okay',
  'sure',
  'approve',
  'approved',
  'confirm',
  'confirmed',
  'proceed',
  'go ahead',
  'do it',
  'send it',
  'go for it',
  'lgtm',
  'looks good',
  'sounds good',
];
const NEGATIVE = [
  'no',
  'nope',
  'nah',
  'n',
  'reject',
  'rejected',
  'cancel',
  'decline',
  'deny',
  'stop',
  'abort',
  'never mind',
  'nevermind',
];
const NEGATORS = ['dont', 'do not', 'not'];
const NEUTRAL = [
  'please',
  'thanks',
  'thank you',
  'thank',
  'you',
  'it',
  'that',
  'this',
  'now',
  'sir',
  'alfred',
  'the',
  'to',
  'one',
];
const ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  last: -1,
};

type Kind = 'pos' | 'neg' | 'negator' | 'neutral' | 'all' | 'index';
const PHRASES = new Map<string, Kind>();
for (const p of POSITIVE) PHRASES.set(p, 'pos');
for (const p of NEGATIVE) PHRASES.set(p, 'neg');
for (const p of NEGATORS) PHRASES.set(p, 'negator');
for (const p of NEUTRAL) PHRASES.set(p, 'neutral');
for (const p of ['all', 'both', 'everything']) PHRASES.set(p, 'all');
const MAX_PHRASE_WORDS = 2;

function normalise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[👍✅👌🙆]/gu, ' yes ')
    .replace(/[👎❌🚫🙅]/gu, ' no ')
    .replace(/[’'`]/g, '')
    .replace(/#/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function matchApprovalIntent(text: string): ApprovalIntent | null {
  const words = normalise(text);
  if (words.length === 0 || words.length > 7) return null;

  let polarity: 'approve' | 'reject' | undefined;
  let negate = false;
  let scope: Scope = { kind: 'only' };
  let seenPolarity = false;
  const setPolarity = (p: 'approve' | 'reject'): boolean => {
    const eff = negate ? (p === 'approve' ? 'reject' : 'approve') : p;
    negate = false;
    if (polarity && polarity !== eff) return false; // "yes no": contradictory, fail closed
    polarity = eff;
    seenPolarity = true;
    return true;
  };

  for (let i = 0; i < words.length;) {
    let matched = false;
    for (let n = Math.min(MAX_PHRASE_WORDS, words.length - i); n >= 1 && !matched; n--) {
      const phrase = words.slice(i, i + n).join(' ');
      const kind = PHRASES.get(phrase);
      if (kind) {
        matched = true;
        i += n;
        if (kind === 'pos' && !setPolarity('approve')) return null;
        else if (kind === 'neg' && !setPolarity('reject')) return null;
        else if (kind === 'negator') negate = true;
        else if (kind === 'all') scope = { kind: 'all' };
      } else if (n === 1) {
        const w = words[i]!;
        const ord = ORDINALS[w];
        const num = /^\d{1,2}$/.test(w) ? Number(w) : undefined;
        if (ord !== undefined || (num !== undefined && num > 0)) {
          scope = { kind: 'index', n: ord ?? num! };
          matched = true;
          i += 1;
        }
      }
    }
    if (!matched) return null; // any word we do not understand means this is not a bare yes/no
  }
  if (negate) {
    // "dont" / "do not" on their own, or "no dont": a refusal
    if (!setPolarity('approve')) return null;
  }
  if (!seenPolarity || !polarity) return null;
  return { decision: polarity, scope };
}
