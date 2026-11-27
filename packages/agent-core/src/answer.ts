import type { LlmToolDef } from '@alfred/llm-provider';
import type { Evidence, EvidenceLedger } from './evidence.js';

export const SUBMIT_ANSWER = 'submit_answer';

export interface StructuredAnswer {
  /** One or two plain sentences. No data claims here that are not also in `facts`. */
  answer: string;
  /** Statements about the user's data. Each one MUST cite the evidence ids (E1, E2...) that prove it. */
  facts: Array<{ claim: string; evidence: string[] }>;
  /** Things you assumed because the user did not say. Never state them as facts. */
  assumptions: string[];
  /** Your own advice or ideas. Not verified data. */
  suggestions: string[];
  /** What you could not find out or verify. Say so instead of guessing. */
  unknown: string[];
}

/** The terminal "function" the model calls to answer. It is validated by code before the user sees anything. */
export const SUBMIT_ANSWER_TOOL: LlmToolDef = {
  name: SUBMIT_ANSWER,
  description:
    "Deliver your final answer. Use this whenever your answer is about the user's data or actions (emails, assignments, grades, calendar, coding tasks, memories) or contains figures. " +
    'Every entry in `facts` must cite evidence ids from tool results (e.g. "E2"). Put guesses in `assumptions`, ideas in `suggestions`, and anything you could not verify in `unknown`. ' +
    'Do not call other tools in the same response.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['answer', 'facts', 'assumptions', 'suggestions', 'unknown'],
    properties: {
      answer: { type: 'string', minLength: 1, maxLength: 400 },
      facts: {
        type: 'array',
        maxItems: 30,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['claim', 'evidence'],
          properties: {
            claim: { type: 'string', minLength: 1, maxLength: 400 },
            evidence: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: { type: 'string', pattern: '^E[0-9]+$' },
            },
          },
        },
      },
      assumptions: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 300 } },
      suggestions: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 300 } },
      unknown: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 300 } },
    },
  },
};

const fmtUtc = (iso: string) => iso.replace('T', ' ').slice(0, 16) + ' UTC';

const OUTCOME_WORDS: Record<string, string> = {
  tool_error: 'returned an error',
  timeout: 'timed out',
  unknown_outcome: 'has an UNKNOWN outcome (it may or may not have happened)',
  invalid_output: 'returned data that failed validation and was discarded',
};

/** Problems that must be shown to the reader no matter what the model wrote. */
export function problemLines(ledger: EvidenceLedger): string[] {
  return ledger.failures.map(
    (e) =>
      `${e.tool} ${OUTCOME_WORDS[e.failure ?? ''] ?? `failed (${e.failure ?? 'unknown reason'})`} [${e.id}]`,
  );
}

/** Verified-state of each executed side effect. */
export function actionLines(ledger: EvidenceLedger): string[] {
  return ledger.sideEffects.map((e) => {
    if (!e.ok) return `${e.tool}: FAILED [${e.id}]`;
    const v = e.verification.status;
    const state =
      v === 'verified'
        ? 'executed and independently verified'
        : v === 'failed'
          ? 'executed but verification FAILED'
          : 'executed, not independently verified';
    return `${e.tool}: ${state} [${e.id}]`;
  });
}

function sources(ledger: EvidenceLedger, cited: Set<string>): string[] {
  return ledger.all
    .filter((e) => cited.has(e.id) || e.sideEffect || !e.ok)
    .map(
      (e) =>
        `[${e.id}] ${e.tool} · call ${e.toolCallId.slice(-8)} · retrieved ${fmtUtc(e.retrievedAt)}${e.stale ? ' · SOURCE DATA MAY BE OUT OF DATE' : ''}`,
    );
}

/**
 * The text the user actually reads. Built by code from the validated structure: the model cannot add
 * unlabelled claims, and cannot leave out failures or unverified actions.
 */
export function renderAnswer(
  a: Pick<StructuredAnswer, 'answer'> & Partial<StructuredAnswer>,
  ledger: EvidenceLedger,
  o: { note?: string } = {},
): string {
  const lines: string[] = [a.answer.trim()];
  const cited = new Set<string>();
  if (a.facts?.length) {
    lines.push('', 'Verified:');
    for (const f of a.facts) {
      f.evidence.forEach((id) => cited.add(id));
      const stale = f.evidence.some((id) => ledger.get(id)?.stale);
      lines.push(
        `• ${f.claim.trim()} [${f.evidence.join(', ')}]${stale ? ' (source data may be out of date)' : ''}`,
      );
    }
  }
  if (a.assumptions?.length)
    lines.push('', 'Assumptions (not verified):', ...a.assumptions.map((x) => `• ${x}`));
  if (a.suggestions?.length)
    lines.push(
      '',
      'Suggestions (my own ideas, not verified data):',
      ...a.suggestions.map((x) => `• ${x}`),
    );
  if (a.unknown?.length)
    lines.push('', 'Unknown / could not verify:', ...a.unknown.map((x) => `• ${x}`));
  const actions = actionLines(ledger);
  if (actions.length) lines.push('', 'Actions:', ...actions.map((x) => `• ${x}`));
  const problems = problemLines(ledger);
  if (problems.length)
    lines.push(
      '',
      '⚠ Tool problems (information from these is missing):',
      ...problems.map((x) => `• ${x}`),
    );
  if (o.note) lines.push('', o.note);
  const src = sources(ledger, cited);
  if (src.length) lines.push('', 'Sources:', ...src);
  return lines.join('\n');
}

const STOP = new Set(
  "the and for that this with from have has are was were you your will its it's not but can all any into than then they them their about what when where which would could should been being also just very".split(
    ' ',
  ),
);
const tokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s:]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
/** True when the headline already says (nearly) everything this fact says. */
export function covers(answer: string, claim: string): boolean {
  // 5-letter stems, so "reminder"/"remind" and "cancel"/"cancelling" count as the same word
  const stem = (w: string) => w.slice(0, 5);
  const want = tokens(claim).map(stem);
  if (want.length === 0) return true;
  const have = new Set(tokens(answer).map(stem));
  return want.filter((w) => have.has(w)).length / want.length >= 0.7;
}

const human = (tool: string) => tool.replace(/_/g, ' ');
const sentence = (s: string) => {
  const t = s.trim();
  return /[.!?…)"']$/.test(t) ? t : `${t}.`;
};

/**
 * The same validated structure, written the way a person texts. Nothing is dropped that matters for honesty:
 * unverified actions, failed tools, stale data, assumptions and unknowns are all still said, in plain words. Only the
 * machinery goes: no headings, no evidence ids, no source list (the run records them for audit).
 */
export function renderChat(
  a: Pick<StructuredAnswer, 'answer'> & Partial<StructuredAnswer>,
  ledger: EvidenceLedger,
  o: { note?: string } = {},
): string {
  const blocks: string[] = [a.answer.trim()];
  // Facts the headline already says are not repeated (they were still checked against their evidence).
  const extra = (a.facts ?? []).filter((f) => !covers(a.answer, f.claim));
  if (extra.length) {
    const lines = extra.map((f) => {
      const stale = f.evidence.some((id) => ledger.get(id)?.stale);
      return `${f.claim.trim()}${stale ? ' (this data may be out of date)' : ''}`;
    });
    blocks.push(lines.length === 1 ? sentence(lines[0]!) : lines.map((l) => `- ${l}`).join('\n'));
  }
  if (a.assumptions?.length)
    blocks.push(
      `I'm assuming ${a.assumptions.map((x) => x.trim().replace(/[.!]$/, '')).join('; ')}.`,
    );
  if (a.suggestions?.length)
    blocks.push(
      a.suggestions.length === 1
        ? `Suggestion: ${sentence(a.suggestions[0]!)}`
        : `Suggestions:\n${a.suggestions.map((x) => `- ${x.trim()}`).join('\n')}`,
    );
  if (a.unknown?.length)
    blocks.push(
      a.unknown.length === 1
        ? `I couldn't find out: ${sentence(a.unknown[0]!)}`
        : `Couldn't find out:\n${a.unknown.map((x) => `- ${x.trim()}`).join('\n')}`,
    );
  blocks.push(...chatFootnotes(ledger, o.note));
  return blocks.join('\n\n');
}

/** What must be said regardless of what the model wrote: action outcomes and tool failures. */
export function chatFootnotes(ledger: EvidenceLedger, note?: string): string[] {
  const out: string[] = [];
  if (note) out.push(note);
  for (const e of ledger.sideEffects) {
    if (!e.ok) out.push(`${human(e.tool)} didn't go through.`);
    // a verified action needs no footnote: saying it happened is already allowed, and nothing is left to caveat
    else if (e.verification.status === 'verified') continue;
    else if (e.verification.status === 'failed')
      out.push(`I ran ${human(e.tool)}, but when I checked, it doesn't look like it worked.`);
    else out.push(`I ran ${human(e.tool)}, but I couldn't confirm it actually went through.`);
  }
  for (const e of ledger.failures)
    out.push(
      `Heads up: ${human(e.tool)} ${OUTCOME_WORDS[e.failure ?? ''] ?? 'failed'}, so some information may be missing.`,
    );
  return out;
}

export type { Evidence };
