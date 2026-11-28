import { addDays, localDate, weekday, zonedToUtc } from '@alfred/toolkit';

export type BriefingKind = 'morning' | 'evening' | 'weekly';

/**
 * Fixed prompts. The model may choose a briefing's kind and time, never its text: a scheduled run is a standing
 * instruction, so an injected message must not be able to plant one.
 */
export const BRIEFING_PROMPTS: Record<BriefingKind, string> = {
  morning:
    'Prepare my morning briefing. Use your tools to check what matters today: my open responsibilities (responsibility_list), and anything available about my calendar, important unread email and assignment deadlines. Be brief and concrete, lead with what needs action, and state plainly which sources you could not reach. Report only what the tools returned.',
  evening:
    'Prepare my evening wrap-up. Use your tools to list my open responsibilities and anything due tomorrow, and anything that still needs my action. Be brief. State plainly which sources you could not reach. Report only what the tools returned.',
  weekly:
    'Prepare my weekly review. Use your tools to list my open and recently completed responsibilities, upcoming deadlines for the next seven days, and anything that keeps getting postponed. Be brief and state plainly which sources you could not reach. Report only what the tools returned.',
};

/**
 * The run for a briefing the owner described in their own words: their request is the task, the model does the
 * rest with its tools. The framing only keeps it a report (nothing is sent or changed because of it).
 */
export const focusedBriefingPrompt = (focus: string) =>
  `This is the scheduled briefing I asked for, in my words: "${focus}". Use your tools to do what I asked and report back. It is a report: don't take actions because of it. Say plainly which sources you could not reach. Report only what the tools returned.`;

export const BRIEFING_DAYS = {
  daily: [0, 1, 2, 3, 4, 5, 6],
  weekdays: [1, 2, 3, 4, 5],
  weekends: [0, 6],
} as const;
export type BriefingDays = keyof typeof BRIEFING_DAYS;

/** The next instant strictly after `after` at which the local wall clock reads `time` on one of `days` (0 = Sunday). */
export function nextBriefingRun(
  cfg: { time: string; days: readonly number[]; timezone: string },
  after: Date,
): Date {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(cfg.time);
  if (!m) throw new Error('time must be HH:MM (24-hour)');
  if (cfg.days.length === 0) throw new Error('at least one day is required');
  const start = localDate(after, cfg.timezone);
  for (let i = 0; i < 9; i++) {
    const day = addDays(start, i);
    if (!cfg.days.includes(weekday(day))) continue;
    const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
    const at = zonedToUtc(
      { year: y, month: mo, day: d, hour: Number(m[1]), minute: Number(m[2]) },
      cfg.timezone,
    );
    if (at > after) return at;
  }
  throw new Error('no run time found');
}
