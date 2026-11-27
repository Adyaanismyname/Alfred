/** Timezone arithmetic without a date library. Instants are UTC `Date`s; zones are IANA names. */

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimezone(tz: string): boolean {
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

export interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Wall-clock parts of an instant in a zone. */
export function partsInZone(d: Date, tz: string): Parts {
  const o: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(d)) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return {
    year: o.year!,
    month: o.month!,
    day: o.day!,
    hour: o.hour!,
    minute: o.minute!,
    second: o.second!,
  };
}

/** Offset of the zone from UTC at an instant, in minutes (positive east of UTC). */
export function offsetMinutes(d: Date, tz: string): number {
  const p = partsInZone(d, tz);
  return Math.round(
    (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
      Math.floor(d.getTime() / 1000) * 1000) /
      60000,
  );
}

/** The instant at which the wall clock in `tz` reads the given local time. */
export function zonedToUtc(
  local: { year: number; month: number; day: number; hour?: number; minute?: number },
  tz: string,
): Date {
  const naive = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour ?? 0,
    local.minute ?? 0,
  );
  let guess = naive - offsetMinutes(new Date(naive), tz) * 60000;
  guess = naive - offsetMinutes(new Date(guess), tz) * 60000; // second pass resolves DST edges
  return new Date(guess);
}

/** `YYYY-MM-DD` of an instant in a zone. */
export function localDate(d: Date, tz: string): string {
  const p = partsInZone(d, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function startOfDay(dateIso: string, tz: string): Date {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  return zonedToUtc({ year: y, month: m, day: d }, tz);
}

export function addDays(dateIso: string, n: number): string {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekday(dateIso: string): number {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
}

export function formatLocal(d: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(d);
}

export interface Interval {
  start: Date;
  end: Date;
}

export interface WorkingHours {
  start: string;
  end: string;
  days: number[];
} // "09:00", "18:00", 0-6

/** Free intervals of at least `minMinutes` inside working hours, given busy intervals. */
export function findFreeSlots(
  busy: Interval[],
  range: Interval,
  minMinutes: number,
  tz: string,
  hours: WorkingHours = { start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5] },
): Interval[] {
  const sorted = busy
    .filter((b) => b.end > range.start && b.start < range.end)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const [sh, sm] = hours.start.split(':').map(Number) as [number, number];
  const [eh, em] = hours.end.split(':').map(Number) as [number, number];
  const out: Interval[] = [];
  for (
    let day = localDate(range.start, tz);
    startOfDay(day, tz) < range.end;
    day = addDays(day, 1)
  ) {
    if (!hours.days.includes(weekday(day))) continue;
    const [y, m, d] = day.split('-').map(Number) as [number, number, number];
    let cursor = new Date(
      Math.max(
        zonedToUtc({ year: y, month: m, day: d, hour: sh, minute: sm }, tz).getTime(),
        range.start.getTime(),
      ),
    );
    const dayEnd = new Date(
      Math.min(
        zonedToUtc({ year: y, month: m, day: d, hour: eh, minute: em }, tz).getTime(),
        range.end.getTime(),
      ),
    );
    for (const b of sorted) {
      if (b.end <= cursor) continue;
      if (b.start >= dayEnd) break;
      if (b.start.getTime() - cursor.getTime() >= minMinutes * 60000)
        out.push({ start: cursor, end: new Date(Math.min(b.start.getTime(), dayEnd.getTime())) });
      if (b.end > cursor) cursor = b.end;
    }
    if (dayEnd.getTime() - cursor.getTime() >= minMinutes * 60000)
      out.push({ start: cursor, end: dayEnd });
  }
  return out;
}

export const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
