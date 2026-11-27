import { domainsIn } from './grounding.js';

export interface Complexity {
  complex: boolean;
  reasons: string[];
}

const PLANNING =
  /\b(plan|prioriti[sz]e|compare|analy[sz]e|summari[sz]e (my|the|all)|organi[sz]e|work out|figure out|schedule .* around|reschedule|investigate|reconcile|draft and)\b/i;
const SEQUENCE =
  /\b(then|after that|afterwards|and also|as well as|first[, ].*(then|next)|once (that|it)'?s done|followed by)\b/gi;

/**
 * Decide up front, from the request alone, whether the cheap model should even be tried. Deterministic and
 * conservative: it only ever promotes to the stronger model, never demotes.
 */
export function assessComplexity(message: string): Complexity {
  const reasons: string[] = [];
  const domains = domainsIn(message);
  if (domains.length >= 2) reasons.push(`spans ${domains.length} areas (${domains.join(', ')})`);
  if (PLANNING.test(message) && (domains.length >= 1 || message.length > 120))
    reasons.push('asks for planning or analysis');
  if ((message.match(SEQUENCE) ?? []).length >= 2) reasons.push('has several dependent steps');
  if (message.length > 600) reasons.push('long request');
  return { complex: reasons.length > 0, reasons };
}

export interface EscalationSignals {
  /** Consecutive invalid / duplicate / malformed tool calls. */
  strikes: number;
  /** Tool calls that executed but failed. */
  toolFailures: number;
  /** Answers the grounding check rejected. */
  answerRejections: number;
  /** submit_answer calls that did not match the schema. */
  malformedAnswers: number;
}

/** Returns the reason to escalate, or undefined to stay on the current model. */
export function escalationReason(s: EscalationSignals): string | undefined {
  if (s.strikes >= 2) return 'repeated invalid or duplicate tool calls';
  if (s.toolFailures >= 2) return 'repeated tool failures';
  if (s.answerRejections >= 1) return 'the first answer failed verification';
  if (s.malformedAnswers >= 2) return 'could not produce a valid structured answer';
  return undefined;
}
