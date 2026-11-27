import {
  addDays,
  formatLocal,
  isValidTimezone,
  localDate,
  partsInZone,
  startOfDay,
  weekday,
  zonedToUtc,
} from './time.js';

export class DateMathError extends Error {}

export type DateMathInput =
  | {
      op: 'add';
      from: string;
      amount: number;
      unit: 'days' | 'hours' | 'minutes';
      timezone: string;
    }
  | { op: 'diff'; from: string; to: string; timezone: string }
  | { op: 'weekday'; from: string; timezone: string }
  | { op: 'start_of_day'; from: string; timezone: string };

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parse(s: string): Date {
  const d = new Date(s);
  if (Number.isNaN(d.getTime()))
    throw new DateMathError(`not a valid ISO date/time: ${s.slice(0, 40)}`);
  return d;
}

export interface DateMathResult {
  utc?: string;
  local?: string;
  weekday?: string;
  days?: number;
  hours?: number;
  minutes?: number;
  /** Whole calendar days between the two local dates (what people mean by "3 days left"). */
  calendarDays?: number;
}

/** All date arithmetic the agent needs, done in code and in the user's zone (DST-correct). */
export function dateMath(i: DateMathInput): DateMathResult {
  if (!isValidTimezone(i.timezone)) throw new DateMathError(`unknown timezone ${i.timezone}`);
  const from = parse(i.from);
  switch (i.op) {
    case 'add': {
      let out: Date;
      if (i.unit === 'days') {
        // Calendar days keep the wall-clock time across DST changes.
        const p = partsInZone(from, i.timezone);
        const [y, m, d] = addDays(localDate(from, i.timezone), Math.trunc(i.amount))
          .split('-')
          .map(Number) as [number, number, number];
        out = zonedToUtc({ year: y, month: m, day: d, hour: p.hour, minute: p.minute }, i.timezone);
      } else out = new Date(from.getTime() + i.amount * (i.unit === 'hours' ? 3_600_000 : 60_000));
      return {
        utc: out.toISOString(),
        local: formatLocal(out, i.timezone),
        weekday: WEEKDAYS[weekday(localDate(out, i.timezone))],
      };
    }
    case 'diff': {
      const to = parse(i.to);
      const ms = to.getTime() - from.getTime();
      const a = localDate(from, i.timezone);
      const b = localDate(to, i.timezone);
      const calendarDays = Math.round(
        (startOfDay(b, i.timezone).getTime() - startOfDay(a, i.timezone).getTime()) / 86_400_000,
      );
      return {
        minutes: Math.round(ms / 60_000),
        hours: Number((ms / 3_600_000).toFixed(2)),
        days: Number((ms / 86_400_000).toFixed(2)),
        calendarDays,
      };
    }
    case 'weekday':
      return {
        weekday: WEEKDAYS[weekday(localDate(from, i.timezone))],
        local: formatLocal(from, i.timezone),
      };
    case 'start_of_day': {
      const s = startOfDay(localDate(from, i.timezone), i.timezone);
      return { utc: s.toISOString(), local: formatLocal(s, i.timezone) };
    }
  }
}
