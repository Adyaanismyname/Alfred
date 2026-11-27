/**
 * When Alfred next brings a responsibility up. Pure, deterministic code: the model decides WHAT matters
 * (a title and an optional due time); WHEN to nag is never left to it.
 */
const H = 3_600_000;
const OVERDUE_GAPS_H = [4, 24, 48, 72, 168];
export const MAX_FOLLOW_UPS = 8;

/** The reminders that will be sent before the due time, for telling the owner exactly what to expect. */
export function plannedReminders(r: { dueAt: Date | null; mode: FollowUpMode }, now: Date): Date[] {
  if (r.mode === 'none' && !r.dueAt) return [];
  if (!r.dueAt) return [new Date(now.getTime() + 72 * H)];
  const due = r.dueAt.getTime();
  const at = r.mode === 'standard' ? [due - 24 * H, due - 2 * H, due] : [due];
  return at.filter((t) => t > now.getTime()).map((t) => new Date(t));
}

export type FollowUpMode = 'standard' | 'at_due' | 'none';

export function nextFollowUp(
  r: { dueAt: Date | null; followUpCount: number; mode: FollowUpMode },
  now: Date,
): Date | null {
  if (r.mode === 'none' && !r.dueAt) return null;
  if (r.followUpCount >= MAX_FOLLOW_UPS) return null;
  const t = now.getTime();
  if (r.dueAt) {
    const due = r.dueAt.getTime();
    const upcoming =
      r.mode === 'standard'
        ? [due - 24 * H, due - 2 * H, due]
        : r.mode === 'at_due'
          ? [due]
          : [due];
    const next = upcoming.find((c) => c > t);
    if (next !== undefined) return new Date(next);
    // Past due and still open: keep nudging, with growing gaps, then stop.
    const idx = Math.max(0, r.followUpCount - upcoming.length);
    return new Date(t + OVERDUE_GAPS_H[Math.min(idx, OVERDUE_GAPS_H.length - 1)]! * H);
  }
  // No due date: a gentle check-in every three days, four times.
  return r.followUpCount >= 4 ? null : new Date(t + 72 * H);
}
