import { createHash } from 'node:crypto';
import {
  earliest,
  wakeable,
  type Prisma,
  type PrismaClient,
  type Wakeable,
} from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { formatLocal } from '@alfred/toolkit';
import { nextBriefingRun } from './briefing.js';
import type { Notifier } from './scheduler.js';

/**
 * Academic notification preferences. Everything is OFF until the owner turns something on: Alfred never starts
 * sending recurring academic messages on its own.
 */
export interface AcademicPrefs {
  newAssignments: boolean;
  deadlineChanges: boolean;
  overdue: boolean;
  newQuizzes: boolean;
  announcements: boolean;
  materials: boolean;
  grades: boolean;
  /** Hours before each assignment/quiz deadline to remind, e.g. [24, 2]. Empty = no reminders. */
  reminderHours: number[];
  briefing: { cadence: 'daily' | 'weekly'; time: string; weekday?: number } | null;
  /** When overdue alerts were switched on: only deadlines after this are reported. */
  overdueSince?: string;
  updatedAt?: string;
}
export const DEFAULT_ACADEMIC_PREFS: AcademicPrefs = {
  newAssignments: false,
  deadlineChanges: false,
  overdue: false,
  newQuizzes: false,
  announcements: false,
  materials: false,
  grades: false,
  reminderHours: [],
  briefing: null,
};
const PREFS_KEY = 'lms.notifications';

export async function readAcademicPrefs(prisma: PrismaClient): Promise<AcademicPrefs> {
  const s = await prisma.setting.findUnique({ where: { key: PREFS_KEY } });
  return { ...DEFAULT_ACADEMIC_PREFS, ...((s?.value as Partial<AcademicPrefs> | undefined) ?? {}) };
}

export async function writeAcademicPrefs(
  prisma: PrismaClient,
  patch: Partial<AcademicPrefs>,
  now = new Date(),
): Promise<AcademicPrefs> {
  const prev = await readAcademicPrefs(prisma);
  const next: AcademicPrefs = { ...prev, ...patch, updatedAt: now.toISOString() };
  if (next.overdue && !prev.overdue) next.overdueSince = now.toISOString();
  next.reminderHours = [...new Set(next.reminderHours.filter((h) => h > 0 && h <= 24 * 14))].sort(
    (a, b) => b - a,
  );
  if (next.briefing && !/^([01]\d|2[0-3]):[0-5]\d$/.test(next.briefing.time))
    throw new Error('briefing time must be HH:MM (24-hour)');
  const value = next as unknown as Prisma.InputJsonValue;
  await prisma.setting.upsert({
    where: { key: PREFS_KEY },
    create: { key: PREFS_KEY, value },
    update: { value },
  });
  return next;
}

export interface AcademicSchedulerDeps {
  prisma: PrismaClient;
  notifications: Notifier;
  timezone: string;
  /** Starts a background LMS sync (a task the worker runs through the MCP server). Idempotent per key. */
  sync?: { intervalMinutes: number; enqueue(key: string): Promise<void> };
  log?: Logger;
  now?: () => Date;
}

const ANNOUNCE_BATCH = 500;
const URGENT_LEAD_HOURS = 3;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const keyOf = (parts: string[]) =>
  createHash('sha256').update(parts.sort().join(',')).digest('hex').slice(0, 24);

type Rec = {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  dueAt: Date | null;
  openAt: Date | null;
  status: string | null;
  score: number | null;
  maxScore: number | null;
  data: unknown;
  removedAt: Date | null;
  course: { code: string | null; name: string; current: boolean };
};
const courseLabel = (r: Rec) => r.course.code || r.course.name;
const DONE = (r: { kind: string; status: string | null }) =>
  (r.kind === 'ASSIGNMENT' && r.status === 'submitted') ||
  (r.kind === 'QUIZ' && r.status === 'finished');
const NOT_SUBMITTED = new Set(['new', 'reopened', 'draft']);

/**
 * Deterministic academic follow-through, run by the always-on worker: starts the periodic sync, then turns synced
 * changes into notifications, sends deadline reminders and the academic briefing. No model is involved; every
 * message has a dedupe key, so a restart or repeated tick never repeats anything.
 */
export class AcademicScheduler {
  private w: Wakeable | undefined;
  private lastSlot = -1;
  constructor(private readonly d: AcademicSchedulerDeps) {}
  private now() {
    return this.d.now?.() ?? new Date();
  }
  private fmt(d: Date) {
    return formatLocal(d, this.d.timezone);
  }

  async tick(): Promise<{
    synced: boolean;
    announced: number;
    reminders: number;
    overdue: number;
    briefing: boolean;
  }> {
    const synced = await this.enqueueSync();
    const prefs = await readAcademicPrefs(this.d.prisma);
    const announced = await this.announce(prefs);
    await this.suppressObsolete();
    const reminders = await this.reminders(prefs);
    const overdue = await this.overdue(prefs);
    const briefing = await this.briefing(prefs);
    return { synced, announced, reminders, overdue, briefing };
  }

  private async enqueueSync(): Promise<boolean> {
    if (!this.d.sync) return false;
    const slot = Math.floor(this.now().getTime() / (this.d.sync.intervalMinutes * 60_000));
    if (slot === this.lastSlot) return false;
    await this.d.sync.enqueue(`lms.sync:${slot}`);
    this.lastSlot = slot;
    return true;
  }

  // ---------------------------------------------------------------- changes -> notifications

  private async announce(p: AcademicPrefs): Promise<number> {
    const changes = await this.d.prisma.recordChange.findMany({
      where: { notifiedAt: null },
      orderBy: { id: 'asc' },
      take: ANNOUNCE_BATCH,
      include: {
        record: { include: { course: { select: { code: true, name: true, current: true } } } },
      },
    });
    if (!changes.length) return 0;
    const groups = new Map<
      string,
      {
        cat: string;
        course: string;
        items: Array<{ id: number; r: Rec; diff: Record<string, [unknown, unknown]> }>;
      }
    >();
    const add = (cat: string, c: (typeof changes)[number]) => {
      const r = c.record as unknown as Rec;
      const k = `${cat}|${courseLabel(r)}`;
      const g = groups.get(k) ?? { cat, course: courseLabel(r), items: [] };
      g.items.push({ id: c.id, r, diff: (c.diff ?? {}) as Record<string, [unknown, unknown]> });
      groups.set(k, g);
    };
    for (const c of changes) {
      const r = c.record;
      if (r.removedAt) continue;
      const diff = (c.diff ?? {}) as Record<string, unknown>;
      const linked = r.data && typeof r.data === 'object' && 'assignment' in (r.data as object);
      if (c.change === 'CREATED') {
        if (r.kind === 'ASSIGNMENT' && p.newAssignments) add('assignment', c);
        else if (r.kind === 'QUIZ' && p.newQuizzes) add('quiz', c);
        else if (r.kind === 'ANNOUNCEMENT' && p.announcements) add('announcement', c);
        else if (r.kind === 'MATERIAL' && p.materials && !linked) add('material', c);
        else if (r.kind === 'GRADE' && p.grades && r.status === 'graded') add('grade', c);
      } else if (c.change === 'UPDATED') {
        if (
          (r.kind === 'ASSIGNMENT' || r.kind === 'QUIZ') &&
          'dueAt' in diff &&
          p.deadlineChanges &&
          !DONE(r)
        )
          add('deadline', c);
        else if (
          r.kind === 'GRADE' &&
          p.grades &&
          r.status === 'graded' &&
          ('status' in diff || 'score' in diff)
        )
          add('grade', c);
      }
    }
    let n = 0;
    for (const g of groups.values()) {
      const text = this.describe(g.cat, g.course, g.items);
      await this.d.notifications.notify({
        kind: `lms.${g.cat}`,
        dedupeKey: `lms:${g.cat}:${keyOf(g.items.map((i) => String(i.id)))}`,
        title: text.title,
        body: text.body,
        data: { recordIds: g.items.map((i) => i.r.id) },
      });
      n++;
    }
    // Everything looked at is done, announced or not: turning a preference on later never replays history.
    await this.d.prisma.recordChange.updateMany({
      where: { id: { in: changes.map((c) => c.id) } },
      data: { notifiedAt: this.now() },
    });
    return n;
  }

  private describe(
    cat: string,
    course: string,
    items: Array<{ r: Rec; diff: Record<string, [unknown, unknown]> }>,
  ) {
    const names = (max = 5) =>
      items
        .slice(0, max)
        .map((i) => `"${clip(i.r.title, 80)}"`)
        .join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
    const due = (r: Rec) => (r.dueAt ? `due ${this.fmt(r.dueAt)}` : 'no deadline set');
    switch (cat) {
      case 'assignment':
        return {
          title: `New assignment${items.length > 1 ? 's' : ''} in ${course}`,
          body: items
            .map((i) => `New assignment in ${course}: "${clip(i.r.title, 100)}", ${due(i.r)}.`)
            .slice(0, 6)
            .join('\n'),
        };
      case 'quiz':
        return {
          title: `New quiz${items.length > 1 ? 'zes' : ''} in ${course}`,
          body: items
            .map(
              (i) =>
                `New quiz in ${course}: "${clip(i.r.title, 100)}"${i.r.openAt ? `, opens ${this.fmt(i.r.openAt)}` : ''}${i.r.dueAt ? `, closes ${this.fmt(i.r.dueAt)}` : ''}.`,
            )
            .slice(0, 6)
            .join('\n'),
        };
      case 'announcement':
        return {
          title: `New announcement in ${course}`,
          body: items
            .map(
              (i) =>
                `New announcement in ${course}: "${clip(i.r.title, 120)}"${i.r.body ? `\n${clip(i.r.body, 300)}` : ''}`,
            )
            .slice(0, 3)
            .join('\n\n'),
        };
      case 'material':
        return { title: `New material in ${course}`, body: `New in ${course}: ${names()}.` };
      case 'grade':
        return {
          title: `Grade released in ${course}`,
          body: items
            .slice(0, 6)
            .map(
              (i) =>
                `Grade released in ${course}: "${clip(i.r.title, 80)}"${i.r.score !== null ? `: ${i.r.score}${i.r.maxScore ? `/${i.r.maxScore}` : ''}` : ''}.`,
            )
            .join('\n'),
        };
      default: {
        // deadline
        return {
          title: `Deadline changed in ${course}`,
          body: items
            .slice(0, 6)
            .map((i) => {
              const was =
                typeof i.diff.dueAt?.[0] === 'string'
                  ? this.fmt(new Date(i.diff.dueAt[0]))
                  : 'no deadline';
              return `Deadline changed: "${clip(i.r.title, 80)}" (${course}) is now ${due(i.r)} (was ${was}).`;
            })
            .join('\n'),
        };
      }
    }
  }

  // ---------------------------------------------------------------- reminders

  /** Pending reminders for work that was submitted, removed, or moved to another deadline are cancelled. */
  private async suppressObsolete() {
    const pending = await this.d.prisma.notification.findMany({
      where: { status: 'PENDING', kind: { in: ['lms.deadline_reminder', 'lms.overdue'] } },
      select: { id: true, data: true },
    });
    if (!pending.length) return;
    const ids = pending
      .map((n) => (n.data as { recordId?: string } | null)?.recordId)
      .filter((x): x is string => Boolean(x));
    const recs = new Map(
      (
        await this.d.prisma.academicRecord.findMany({
          where: { id: { in: ids } },
          select: { id: true, kind: true, status: true, dueAt: true, removedAt: true },
        })
      ).map((r) => [r.id, r]),
    );
    const stale = pending.filter((n) => {
      const d = n.data as { recordId?: string; dueAt?: string } | null;
      const r = d?.recordId ? recs.get(d.recordId) : undefined;
      return (
        !r || r.removedAt || DONE(r) || (r.dueAt?.toISOString() ?? null) !== (d?.dueAt ?? null)
      );
    });
    if (stale.length)
      await this.d.prisma.notification.updateMany({
        where: { id: { in: stale.map((n) => n.id) }, status: 'PENDING' },
        data: {
          status: 'SUPPRESSED',
          lastError: 'no longer needed (submitted, removed or rescheduled)',
        },
      });
  }

  private openWork(where: Prisma.AcademicRecordWhereInput) {
    return this.d.prisma.academicRecord.findMany({
      where: {
        kind: { in: ['ASSIGNMENT', 'QUIZ'] },
        removedAt: null,
        course: { current: true, removedAt: null },
        ...where,
      },
      include: { course: { select: { code: true, name: true, current: true } } },
      orderBy: { dueAt: 'asc' },
      take: 200,
    }) as unknown as Promise<Rec[]>;
  }

  private async reminders(p: AcademicPrefs): Promise<number> {
    if (!p.reminderHours.length) return 0;
    const now = this.now();
    const leads = [...p.reminderHours].sort((a, b) => a - b);
    const max = leads[leads.length - 1]!;
    const recs = await this.openWork({
      dueAt: { gt: now, lte: new Date(now.getTime() + max * 3600_000) },
    });
    let n = 0;
    for (const r of recs) {
      if (DONE(r)) continue;
      // The tightest reminder whose moment has come; earlier ones that were missed are not sent late.
      const lead = leads.find((h) => now.getTime() >= r.dueAt!.getTime() - h * 3600_000);
      if (lead === undefined) continue;
      const left = r.dueAt!.getTime() - now.getTime();
      const inText =
        left < 3600_000
          ? `${Math.max(1, Math.round(left / 60_000))} minutes`
          : left < 48 * 3600_000
            ? `${Math.round(left / 3600_000)} hours`
            : `${Math.round(left / 86_400_000)} days`;
      const status =
        r.kind === 'QUIZ'
          ? r.status === 'inprogress'
            ? 'attempt in progress'
            : r.status === 'none'
              ? 'not attempted yet'
              : 'attempt status unknown'
          : r.status === 'draft'
            ? 'draft, not submitted'
            : r.status === 'unknown'
              ? 'submission status unknown'
              : r.status === 'offline'
                ? 'submitted outside the LMS'
                : 'not submitted';
      const what = r.kind === 'QUIZ' ? 'Quiz' : 'Assignment';
      const res = (await this.d.notifications.notify({
        kind: 'lms.deadline_reminder',
        dedupeKey: `lms:remind:${r.id}:${r.dueAt!.toISOString()}:${lead}`,
        title: `${what} due in ${inText}`,
        body: `Reminder: ${what.toLowerCase()} "${clip(r.title, 100)}" (${courseLabel(r)}) ${r.kind === 'QUIZ' ? 'closes' : 'is due'} in ${inText}, at ${this.fmt(r.dueAt!)}. Status: ${status}.`,
        urgent: lead <= URGENT_LEAD_HOURS,
        data: { recordId: r.id, dueAt: r.dueAt!.toISOString(), lead },
      })) as { created?: boolean } | undefined;
      if (res?.created !== false) n++;
    }
    return n;
  }

  private async overdue(p: AcademicPrefs): Promise<number> {
    if (!p.overdue || !p.overdueSince) return 0;
    const now = this.now();
    // Only deadlines that passed after the owner asked for this, at most a week back.
    const since = new Date(Math.max(Date.parse(p.overdueSince), now.getTime() - 7 * 86_400_000));
    const recs = await this.openWork({
      kind: 'ASSIGNMENT',
      dueAt: { lt: now, gt: since },
      status: { in: [...NOT_SUBMITTED] },
    });
    let n = 0;
    for (const r of recs) {
      if (!NOT_SUBMITTED.has(r.status ?? '')) continue;
      const res = (await this.d.notifications.notify({
        kind: 'lms.overdue',
        dedupeKey: `lms:overdue:${r.id}:${r.dueAt!.toISOString()}`,
        title: `Overdue: ${clip(r.title, 60)}`,
        body: `"${clip(r.title, 100)}" (${courseLabel(r)}) was due ${this.fmt(r.dueAt!)} and the LMS shows it ${r.status === 'draft' ? 'as a draft, not submitted' : 'not submitted'}.`,
        data: { recordId: r.id, dueAt: r.dueAt!.toISOString() },
      })) as { created?: boolean } | undefined;
      if (res?.created !== false) n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- briefing

  private async briefing(p: AcademicPrefs): Promise<boolean> {
    if (!p.briefing) return false;
    const now = this.now();
    const days =
      p.briefing.cadence === 'weekly' ? [p.briefing.weekday ?? 1] : [0, 1, 2, 3, 4, 5, 6];
    // The latest slot in the last 3 hours (a worker that was down sends it late, not never; older is skipped).
    const slot = nextBriefingRun(
      { time: p.briefing.time, days, timezone: this.d.timezone },
      new Date(now.getTime() - 3 * 3600_000),
    );
    if (slot > now) return false;
    const body = await this.briefingText(p.briefing.cadence === 'weekly' ? 7 : 1, now);
    const res = (await this.d.notifications.notify({
      kind: 'lms.briefing',
      dedupeKey: `lms:briefing:${slot.toISOString()}`,
      title: p.briefing.cadence === 'weekly' ? 'Weekly academic briefing' : 'Academic briefing',
      body,
      urgent: true, // the owner chose this exact time
    })) as { created?: boolean } | undefined;
    return res?.created !== false;
  }

  /** Built by code from synced data only: no model, nothing invented. */
  async briefingText(lookbackDays: number, now = this.now()): Promise<string> {
    const week = new Date(now.getTime() + 7 * 86_400_000);
    const back = new Date(now.getTime() - lookbackDays * 86_400_000);
    const [upcoming, overdue, news, grades, state] = await Promise.all([
      this.openWork({ dueAt: { gt: now, lte: week } }),
      this.openWork({
        kind: 'ASSIGNMENT',
        dueAt: { lt: now, gt: new Date(now.getTime() - 14 * 86_400_000) },
        status: { in: [...NOT_SUBMITTED] },
      }),
      this.d.prisma.academicRecord.findMany({
        where: { kind: 'ANNOUNCEMENT', removedAt: null, postedAt: { gt: back } },
        include: { course: { select: { code: true, name: true } } },
        orderBy: { postedAt: 'desc' },
        take: 5,
      }),
      this.d.prisma.academicRecord.findMany({
        where: { kind: 'GRADE', status: 'graded', removedAt: null, lastChangedAt: { gt: back } },
        include: { course: { select: { code: true, name: true } } },
        orderBy: { lastChangedAt: 'desc' },
        take: 5,
      }),
      this.d.prisma.syncState.findFirst({
        where: { kind: 'lms.assignments' },
        select: { lastSuccessAt: true },
      }),
    ]);
    const label = (c: { code: string | null; name: string }) => c.code || c.name;
    const statusOf = (r: Rec) =>
      r.kind === 'QUIZ'
        ? r.status === 'finished'
          ? 'attempted'
          : r.status === 'none'
            ? 'not attempted'
            : r.status === 'inprogress'
              ? 'in progress'
              : 'status unknown'
        : r.status === 'submitted'
          ? 'submitted'
          : r.status === 'draft'
            ? 'draft'
            : r.status === 'unknown'
              ? 'status unknown'
              : r.status === 'offline'
                ? 'outside the LMS'
                : 'not submitted';
    const lines: string[] = [];
    lines.push(upcoming.length ? 'Due in the next 7 days:' : 'Nothing due in the next 7 days.');
    for (const r of upcoming.slice(0, 10))
      lines.push(
        `• ${this.fmt(r.dueAt!)}: ${clip(r.title, 70)} (${courseLabel(r)}), ${statusOf(r)}`,
      );
    if (upcoming.length > 10) lines.push(`• …and ${upcoming.length - 10} more`);
    if (overdue.length) {
      lines.push('', 'Overdue and not submitted:');
      for (const r of overdue.slice(0, 5))
        lines.push(`• ${clip(r.title, 70)} (${courseLabel(r)}), was due ${this.fmt(r.dueAt!)}`);
    }
    if (news.length) {
      lines.push('', 'New announcements:');
      for (const a of news) lines.push(`• ${label(a.course)}: "${clip(a.title, 80)}"`);
    }
    if (grades.length) {
      lines.push('', 'Grades released:');
      for (const g of grades)
        lines.push(
          `• ${label(g.course)}: ${clip(g.title, 60)}${g.score !== null ? ` ${g.score}${g.maxScore ? `/${g.maxScore}` : ''}` : ''}`,
        );
    }
    const synced = state?.lastSuccessAt;
    lines.push(
      '',
      synced
        ? `LMS data as of ${this.fmt(synced)}${now.getTime() - synced.getTime() > 3 * 3600_000 ? ' (may be out of date: the last syncs failed)' : ''}.`
        : 'The LMS has not been synced successfully yet, so this may be incomplete.',
    );
    return lines.join('\n');
  }

  /**
   * The next moment something academic falls due: the next sync slot (Moodle cannot push, so syncing on a clock is
   * the one deliberate schedule), a reminder lead time, a deadline passing (overdue), the briefing. New LMS changes
   * and preference changes are not waited for: they raise NOTIFY `alfred_schedule`, which calls wake().
   */
  async nextDueAt(): Promise<Date | null> {
    const now = this.now();
    const t = now.getTime();
    const p = await readAcademicPrefs(this.d.prisma);
    if (await this.d.prisma.recordChange.count({ where: { notifiedAt: null }, take: 1 }))
      return now;
    const sync = this.d.sync
      ? new Date((this.lastSlot + 1) * this.d.sync.intervalMinutes * 60_000)
      : null;
    const briefing = p.briefing
      ? nextBriefingRun(
          {
            time: p.briefing.time,
            days:
              p.briefing.cadence === 'weekly' ? [p.briefing.weekday ?? 1] : [0, 1, 2, 3, 4, 5, 6],
            timezone: this.d.timezone,
          },
          now,
        )
      : null;
    let work: Date | null = null;
    if (p.reminderHours.length || p.overdue) {
      for (const r of await this.openWork({ dueAt: { gt: now } })) {
        if (DONE(r)) continue;
        const due = r.dueAt!.getTime();
        const at = [
          ...(p.overdue ? [due + 1000] : []),
          ...p.reminderHours.map((h) => due - h * 3600_000),
        ];
        for (const x of at) if (x > t) work = earliest(work, new Date(x));
      }
    }
    return earliest(sync, briefing, work);
  }

  /** LMS data or preferences changed (NOTIFY `alfred_schedule`). */
  wake() {
    this.w?.wake();
  }

  /** No polling: runs on wake() and at nextDueAt only. */
  start() {
    this.w = wakeable(
      async () => (await this.tick(), this.nextDueAt()),
      (e) =>
        this.d.log?.error(
          { err: e instanceof Error ? e.message : String(e) },
          'academic scheduler tick failed',
        ),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
  }
}
