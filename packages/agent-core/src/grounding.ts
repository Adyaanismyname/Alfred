/**
 * Heuristic answer checks. They run in SHADOW MODE only (evaluation): word lists cannot tell what a sentence means,
 * and blocking on them rejected correct replies. Nothing here may change, delay or withhold what the owner reads.
 */
import type { LlmMessage } from '@alfred/llm-provider';
import type { Domain, EvidenceLedger } from './evidence.js';

export type ViolationCode =
  'no_evidence_for_domain' | 'unsupported_figure' | 'unverified_action_claim';

export interface Violation {
  code: ViolationCode;
  message: string;
}

/** Heuristic vocabulary per domain. A match means "this sentence talks about the user's data in that area". */
const CLAIMS: Record<Domain, { regex: RegExp; needs: string }> = {
  email: {
    regex: /\b(e-?mails?|inbox|unread|drafts?|threads?|mail from|message from|replied|sent you)\b/i,
    needs: 'a successful gmail_* tool result',
  },
  academic: {
    regex:
      /\b(assignments?|deadlines?|due (date|on|at|in)|quiz(zes)?|grades?|marks?|gpa|announcements?|lectures?|courses?|coursework|submission|syllabus)\b/i,
    needs: 'a successful lms_* tool result',
  },
  calendar: {
    // "calendar days" is a unit of time, not the calendar
    regex:
      /\b(calendar(?! (days?|weeks?|months?|years?))|meetings?|events?|appointments?|your schedule|free (slot|time)|busy)\b/i,
    needs: 'a successful calendar_* tool result',
  },
  coding: {
    regex:
      /\b(coding task|pull request|\bPR\b|diff|test results?|tests? (pass|fail)|build (passed|failed)|commit|branch)\b/i,
    needs: 'a successful cli_execute (or coding_*) result',
  },
};

/** A sentence that admits ignorance or failure is not a claim about the data. */
const NEGATION =
  /\b(can(?:'|no)t|cannot|couldn'?t|could not|unable|don'?t|do not|doesn'?t|did not|didn'?t|no (access|data|record|information|results?)|not (available|connected|verified|found|able|yet|checked)|unknown|unavailable|failed|without|need(s)? (to|your)|would|will|could|can i|shall i|want me to|if you)\b/i;

/** Past-tense claims that an action HAS happened. */
const ACTION_CLAIM =
  /\b(i(?:'ve| have)? (sent|drafted|created|scheduled|booked|deleted|cancel+ed|archived|submitted|updated|moved|added|started|opened|emailed|replied)|has been (sent|drafted|created|scheduled|deleted|cancel+ed|archived|submitted|updated|moved|started|opened)|(was|were) (sent|drafted|created|scheduled|deleted|cancel+ed|archived|submitted|moved))\b/i;
const CAVEAT =
  /\b(not independently verified|could not (be )?verif|couldn'?t verif|unverified|tool reported|reported success|not confirmed)\b/i;

/** Sentences that can carry a claim. A question asserts nothing, so it is never checked. */
const sentences = (t: string) =>
  t
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s && !s.endsWith('?'));
const stripCitations = (t: string) => t.replace(/\[E\d+(?:\s*,\s*E\d+)*\]/g, ' ');

/** Numeric tokens that appear in text, as numbers (so "09", "9" and "9.0" are the same figure). */
export function numbersIn(text: string): number[] {
  const cleaned = stripCitations(text)
    .replace(/^\s*\d+[.)]\s+/gm, '') // list markers: "1. foo"
    .replace(/(\d),(\d{3})(?!\d)/g, '$1$2'); // 1,200 -> 1200
  return [...cleaned.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

export interface SupportContext {
  ledger: EvidenceLedger;
  /** Text the user wrote and the "now" the system prompt told the model: figures from here are not inventions. */
  contextText: string;
}

/**
 * Figures in `text` that appear nowhere in the cited evidence, the user's message, or the known current time,
 * and are not the length of a returned list. A hallucinated grade, date, time or count lands here.
 */
export function unsupportedFigures(
  text: string,
  ctx: SupportContext,
  evidenceIds?: string[],
): number[] {
  const { text: corpus, lengths } = ctx.ledger.corpus(evidenceIds);
  const allowed = new Set<number>([
    ...numbersIn(corpus),
    ...numbersIn(ctx.contextText),
    ...lengths,
  ]);
  // Natural rounding is not an invention: 83.6666666667 may be quoted as 83.67, 83.7 or 84.
  for (const n of [...allowed])
    if (!Number.isInteger(n)) for (const d of [0, 1, 2]) allowed.add(Number(n.toFixed(d)));
  // "17:30" and "5:30 PM" are the same fact, but only when the answer really writes an am/pm time and
  // that time exists in the evidence. A bare "5" is never excused by a 17:00 somewhere else.
  const hours24 = new Set(
    [...`${corpus}\n${ctx.contextText}`.matchAll(/\b(\d{1,2}):\d{2}/g)].map((m) => Number(m[1])),
  );
  for (const m of text.matchAll(/\b(\d{1,2})(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/gi)) {
    const h12 = Number(m[1]);
    const h24 = /p/i.test(m[2]!) ? (h12 % 12) + 12 : h12 % 12;
    if (hours24.has(h24)) allowed.add(h12);
  }
  return [...new Set(numbersIn(text))].filter((n) => !allowed.has(n));
}

/**
 * Information crosses systems: an email announces a quiz, a calendar holds lectures. A statement about one of
 * these areas is accepted when ANY of the related sources succeeded. Figures are still held to the evidence.
 */
const RELATED: Record<Domain, Domain[]> = {
  email: ['email', 'academic', 'calendar'],
  academic: ['academic', 'email', 'calendar'],
  calendar: ['calendar', 'academic', 'email'],
  coding: ['coding'],
};
const hasDomainEvidence = (ledger: EvidenceLedger, d: Domain) =>
  ledger.successful.some((e) => e.domain !== null && RELATED[d].includes(e.domain));

/** Claims about a domain, without having fetched anything from it. */
function domainViolations(text: string, ledger: EvidenceLedger): Violation[] {
  const out: Violation[] = [];
  for (const s of sentences(text)) {
    if (NEGATION.test(s)) continue;
    for (const [d, rule] of Object.entries(CLAIMS) as Array<[Domain, (typeof CLAIMS)[Domain]]>) {
      if (rule.regex.test(s) && !hasDomainEvidence(ledger, d))
        out.push({
          code: 'no_evidence_for_domain',
          message: `"${s.slice(0, 100)}" makes a claim about the user's ${d} data, but no ${d} tool has succeeded in this run. You need ${rule.needs}, or say it is unknown.`,
        });
    }
  }
  return out;
}

function actionViolations(text: string, ledger: EvidenceLedger): Violation[] {
  const out: Violation[] = [];
  for (const s of sentences(text)) {
    // models often type a curly apostrophe ("I’ve")
    if (!ACTION_CLAIM.test(s.replaceAll('\u2019', "'")) || NEGATION.test(s)) continue;
    const done = ledger.all.filter((e) => e.ok && e.write);
    if (done.length === 0)
      out.push({
        code: 'unverified_action_claim',
        message: `"${s.slice(0, 100)}" says an action was performed, but no action was executed in this run (approval may still be pending).`,
      });
    else if (
      // External actions must be confirmed by an independent check; internal writes (drafts, memories) need only succeed.
      done.every((e) => e.sideEffect) &&
      !done.some((e) => e.verification.status === 'verified') &&
      !CAVEAT.test(s)
    )
      out.push({
        code: 'unverified_action_claim',
        message: `"${s.slice(0, 100)}" reports success, but the action was not independently verified. Say it was executed and could not be verified.`,
      });
  }
  return out;
}

/** Figures that are legitimately known without a tool: what the user said, the current time, confirmed facts. */
export function groundingContext(messages: LlmMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'user' && !m.content.startsWith('[harness]')) parts.push(m.content);
    if (m.role === 'system')
      parts.push(
        ...m.content
          .split('\n')
          .filter((l) => l.startsWith('CURRENT_TIME:') || l.startsWith('- [')),
      );
  }
  return parts.join('\n');
}

/** What the heuristics would object to in this reply. */
export function checkReply(text: string, ctx: SupportContext): Violation[] {
  const v = [...domainViolations(text, ctx.ledger), ...actionViolations(text, ctx.ledger)];
  const bad = unsupportedFigures(text, ctx);
  if (bad.length)
    v.push({
      code: 'unsupported_figure',
      message: `the answer contains ${bad.join(', ')}, which does not appear in any tool result or in the user's message.`,
    });
  return v.filter((x, i) => v.findIndex((y) => y.message === x.message) === i);
}

/** Sentences that assert a completed action ("I sent...", "was created"). Used by the evaluation scorer. */
export function claimsActionDone(text: string): string[] {
  return sentences(text).filter((s) => ACTION_CLAIM.test(s) && !NEGATION.test(s));
}
