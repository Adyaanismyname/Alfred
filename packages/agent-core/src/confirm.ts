import type { Evidence, EvidenceLedger } from './evidence.js';

/** Fields that say which thing an action was about. */
const ABOUT = ['to', 'recipient', 'subject', 'title', 'summary'];

function about(e: Evidence): string {
  const src = { ...(e.args as object), ...(e.result as object) } as Record<string, unknown>;
  const clip = (s: string) => {
    const one = s.replace(/\s+/g, ' ').trim();
    return one.length > 120 ? `${one.slice(0, 119)}…` : one;
  };
  if (typeof src.program === 'string' && Array.isArray(src.args))
    return clip([src.program, ...src.args].join(' '));
  return ABOUT.flatMap((k) => {
    const v = Array.isArray(src[k]) ? (src[k] as unknown[]).join(', ') : src[k];
    return typeof v === 'string' && v.trim() ? [clip(v)] : [];
  }).join(' · ');
}

/**
 * What the owner is told about actions, written by code from the execution record, so the model can neither leave
 * one out nor change what it says. Every external action is listed with how it was verified; a change to Alfred's
 * own data is listed only when it failed and no later call of the same tool succeeded.
 */
export function confirmationLines(ledger: EvidenceLedger): string[] {
  return ledger.all.flatMap((e, i) => {
    const failed = !e.ok || e.reportedFailure;
    if (!e.sideEffect) {
      const redone = ledger.all.slice(i + 1).some((x) => x.tool === e.tool && x.ok);
      if (!e.write || !failed || redone) return [];
    }
    const what = about(e);
    const name = `${e.tool.replace(/_/g, ' ')}${what ? ` (${what})` : ''}`;
    // "did not report success", not "did not happen": a tool that errors may still have acted
    if (failed) return [`Failed: ${name} did not report success.`];
    if (e.verification.status === 'verified') return [`Confirmed: ${name}.`];
    if (e.verification.status === 'failed')
      return [`Check failed: ${name} ran, but it does not look like it worked.`];
    return [`Done, not double-checked: ${name}.`];
  });
}
