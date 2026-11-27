import type { PrismaClient, Responsibility } from '@alfred/database';
import { zonedToUtc } from '@alfred/toolkit';
import { nextFollowUp, type FollowUpMode } from './followup.js';

export class ResponsibilityError extends Error {}

const MAX_OPEN = 200;

/**
 * Parse a due time the model supplied. With an explicit offset (Z or +05:00) it is absolute; without one it is the
 * owner's local wall-clock time. Never guessed from anything else.
 */
export function parseDue(due: string, timezone: string): Date {
  const s = due.trim();
  if (/(Z|[+-]\d\d:?\d\d)$/i.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) throw new ResponsibilityError('due is not a valid date-time');
    return d;
  }
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d))?/.exec(s);
  if (!m)
    throw new ResponsibilityError(
      'due must look like 2026-12-01T17:00 (local time) or include a UTC offset',
    );
  return zonedToUtc(
    { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: m[4] ? +m[4] : 9, minute: m[5] ? +m[5] : 0 },
    timezone,
  );
}

export class ResponsibilityService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly o: { timezone: string; now?: () => Date },
  ) {}
  private now() {
    return this.o.now?.() ?? new Date();
  }

  async add(a: {
    title: string;
    details?: string;
    due?: string;
    mode?: FollowUpMode;
    source?: string;
  }): Promise<{ row: Responsibility; created: boolean }> {
    const title = a.title.trim();
    if (!title) throw new ResponsibilityError('title is required');
    const dueAt = a.due ? parseDue(a.due, this.o.timezone) : null;
    const dup = await this.prisma.responsibility.findFirst({
      where: { status: 'OPEN', title: { equals: title, mode: 'insensitive' }, dueAt },
    });
    if (dup) return { row: dup, created: false };
    if ((await this.prisma.responsibility.count({ where: { status: 'OPEN' } })) >= MAX_OPEN)
      throw new ResponsibilityError('too many open responsibilities; complete or drop some first');
    const mode = a.mode ?? 'standard';
    const row = await this.prisma.responsibility.create({
      data: {
        title: title.slice(0, 200),
        details: a.details?.slice(0, 1000),
        dueAt,
        followUpMode: mode,
        source: a.source ?? 'USER_STATED',
        nextFollowUpAt: nextFollowUp({ dueAt, followUpCount: 0, mode }, this.now()),
      },
    });
    return { row, created: true };
  }

  async list(status: 'OPEN' | 'DONE' | 'DROPPED' | 'ALL' = 'OPEN', limit = 50) {
    return this.prisma.responsibility.findMany({
      where: status === 'ALL' ? {} : { status },
      // 'ALL' answers "what did I just close?": most recently touched first
      orderBy:
        status === 'ALL'
          ? [{ updatedAt: 'desc' }]
          : [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: Math.min(limit, 100),
    });
  }

  /** Undo a completion or drop: open again, with a fresh reminder schedule (optionally a new due time). */
  async reopen(id: string, due?: string): Promise<boolean> {
    const cur = await this.prisma.responsibility.findFirst({
      where: { id, status: { in: ['DONE', 'DROPPED'] } },
    });
    if (!cur) return false;
    const dueAt = due ? parseDue(due, this.o.timezone) : cur.dueAt;
    await this.prisma.responsibility.update({
      where: { id },
      data: {
        status: 'OPEN',
        completedAt: null,
        dueAt,
        followUpCount: 0,
        nextFollowUpAt: nextFollowUp(
          { dueAt, followUpCount: 0, mode: cur.followUpMode as FollowUpMode },
          this.now(),
        ),
      },
    });
    return true;
  }

  async complete(id: string) {
    return this.finish(id, 'DONE');
  }
  async drop(id: string) {
    return this.finish(id, 'DROPPED');
  }
  private async finish(id: string, status: 'DONE' | 'DROPPED') {
    const r = await this.prisma.responsibility.updateMany({
      where: { id, status: 'OPEN' },
      data: { status, completedAt: this.now(), nextFollowUpAt: null },
    });
    return r.count === 1;
  }

  /** "Remind me again later": the next follow-up moves to `until`, nothing else changes. */
  async snooze(id: string, until: string) {
    const at = parseDue(until, this.o.timezone);
    if (at <= this.now()) throw new ResponsibilityError('snooze time must be in the future');
    return (
      (
        await this.prisma.responsibility.updateMany({
          where: { id, status: 'OPEN' },
          data: { nextFollowUpAt: at },
        })
      ).count === 1
    );
  }

  async reschedule(id: string, due: string) {
    const dueAt = parseDue(due, this.o.timezone);
    const cur = await this.prisma.responsibility.findFirst({ where: { id, status: 'OPEN' } });
    if (!cur) return false;
    await this.prisma.responsibility.update({
      where: { id },
      data: {
        dueAt,
        followUpCount: 0,
        nextFollowUpAt: nextFollowUp(
          { dueAt, followUpCount: 0, mode: cur.followUpMode as FollowUpMode },
          this.now(),
        ),
      },
    });
    return true;
  }
}
