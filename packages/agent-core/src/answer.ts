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

export type { Evidence };
