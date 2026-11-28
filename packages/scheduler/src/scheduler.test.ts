import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { NotificationService } from '@alfred/integrations';
import { RunService, TaskService } from '@alfred/task-engine';
import { dbDescribe, resetDb, testPrisma } from '../../../tests/helpers/db.js';
import { BRIEFING_PROMPTS, focusedBriefingPrompt, nextBriefingRun } from './briefing.js';
import { MAX_FOLLOW_UPS, nextFollowUp } from './followup.js';
import { parseDue, ResponsibilityService } from './responsibilities.js';
import { Scheduler, upsertBriefing } from './scheduler.js';

const H = 3_600_000;
const iso = (s: string) => new Date(s);

describe('follow-up schedule (deterministic)', () => {
  const due = iso('2026-12-01T12:00:00Z');
  it('standard: a day before, two hours before, at the time, then nags with growing gaps and stops', () => {
    let now = iso('2026-11-27T12:00:00Z');
    const seen: number[] = [];
    let count = 0;
    for (;;) {
      const n = nextFollowUp({ dueAt: due, followUpCount: count, mode: 'standard' }, now);
      if (!n) break;
      seen.push(n.getTime());
      now = n;
      count++;
    }
    expect(seen.slice(0, 3)).toEqual([
      due.getTime() - 24 * H,
      due.getTime() - 2 * H,
      due.getTime(),
    ]);
    expect(seen[3]! - seen[2]!).toBe(4 * H); // first overdue nudge after 4h
    expect(seen[4]! - seen[3]!).toBe(24 * H);
    expect(seen).toHaveLength(MAX_FOLLOW_UPS);
  });
  it('at_due skips the early reminders; none with no due date schedules nothing; undated items check in every 3 days', () => {
    const now = iso('2026-11-27T12:00:00Z');
    expect(nextFollowUp({ dueAt: due, followUpCount: 0, mode: 'at_due' }, now)).toEqual(due);
    expect(nextFollowUp({ dueAt: null, followUpCount: 0, mode: 'none' }, now)).toBeNull();
    expect(
      nextFollowUp({ dueAt: null, followUpCount: 0, mode: 'standard' }, now)!.getTime() -
        now.getTime(),
    ).toBe(72 * H);
    expect(nextFollowUp({ dueAt: null, followUpCount: 4, mode: 'standard' }, now)).toBeNull();
  });
  it('skips reminders already in the past', () => {
    const now = iso('2026-12-01T11:00:00Z'); // an hour before due
    expect(nextFollowUp({ dueAt: due, followUpCount: 0, mode: 'standard' }, now)).toEqual(due);
  });
});

describe('briefing times', () => {
  it('finds the next local occurrence, honouring weekdays', () => {
    // Fri 2026-11-27 12:00Z = 17:00 PKT. 08:00 PKT is already past today; next weekday is Monday.
    const n = nextBriefingRun(
      { time: '08:00', days: [1, 2, 3, 4, 5], timezone: 'Asia/Karachi' },
      iso('2026-11-27T12:00:00Z'),
    );
    expect(n.toISOString()).toBe('2026-11-30T03:00:00.000Z');
    expect(
      nextBriefingRun(
        { time: '23:00', days: [0, 1, 2, 3, 4, 5, 6], timezone: 'Asia/Karachi' },
        iso('2026-11-27T12:00:00Z'),
      ).toISOString(),
    ).toBe('2026-11-27T18:00:00.000Z');
  });
  it('is correct across a daylight-saving change', () => {
    const n = nextBriefingRun(
      { time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], timezone: 'America/New_York' },
      iso('2027-03-13T14:00:00Z'),
    );
    expect(n.toISOString()).toBe('2027-03-14T12:00:00.000Z'); // 08:00 EDT = 12:00Z after the 14 March change
  });
  it('rejects bad input', () => {
    expect(() =>
      nextBriefingRun({ time: '8am', days: [1], timezone: 'UTC' }, new Date()),
    ).toThrow();
  });
  it('briefing prompts are fixed text the model cannot alter', () => {
    expect(Object.keys(BRIEFING_PROMPTS).sort()).toEqual(['evening', 'morning', 'weekly']);
  });
});

describe('due times', () => {
  it('takes an explicit offset literally and reads a bare time in the owner timezone', () => {
    expect(parseDue('2026-12-01T17:00:00+05:00', 'Asia/Karachi').toISOString()).toBe(
      '2026-12-01T12:00:00.000Z',
    );
    expect(parseDue('2026-12-01T17:00', 'Asia/Karachi').toISOString()).toBe(
      '2026-12-01T12:00:00.000Z',
    );
    expect(parseDue('2026-12-01', 'Asia/Karachi').toISOString()).toBe('2026-12-01T04:00:00.000Z'); // 09:00 local default
    expect(() => parseDue('tomorrow evening', 'Asia/Karachi')).toThrow();
  });
});

dbDescribe('scheduler (database-backed)', () => {
  let prisma: PrismaClient;
  let runs: RunService;
  let notifications: NotificationService;
  let clock = iso('2026-11-27T12:00:00Z');
  let sched: Scheduler;
  let resp: ResponsibilityService;
  beforeAll(() => void (prisma = testPrisma()));
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDb(prisma);
    clock = iso('2026-11-27T12:00:00Z');
    runs = new RunService(prisma, new TaskService(prisma));
    notifications = new NotificationService(prisma, { now: () => clock });
    sched = new Scheduler({
      prisma,
      runs,
      notifications,
      timezone: 'Asia/Karachi',
      now: () => clock,
    });
    resp = new ResponsibilityService(prisma, { timezone: 'Asia/Karachi', now: () => clock });
  });

  it('runs a due briefing exactly once and schedules the next one', async () => {
    await upsertBriefing(
      prisma,
      { kind: 'morning', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], timezone: 'Asia/Karachi' },
      clock,
    );
    clock = iso('2026-11-28T03:00:30Z'); // just after 08:00 PKT
    expect(await sched.tick()).toMatchObject({ briefings: 1 });
    expect(await sched.tick()).toMatchObject({ briefings: 0 });
    const run = await prisma.agentRun.findFirstOrThrow();
    expect(run).toMatchObject({ origin: 'scheduler', profile: 'reasoning' });
    expect((await prisma.message.findFirstOrThrow({ where: { runId: run.id } })).content).toBe(
      BRIEFING_PROMPTS.morning,
    );
    const a = await prisma.automation.findFirstOrThrow();
    expect(a.nextRunAt!.toISOString()).toBe('2026-11-29T03:00:00.000Z');
    expect(await sched.nextDueAt()).toEqual(a.nextRunAt); // the only timer armed: no polling in between
  });

  it('runs a briefing the owner described with their own request as the task', async () => {
    await upsertBriefing(
      prisma,
      {
        kind: 'morning',
        time: '09:00',
        days: [0, 1, 2, 3, 4, 5, 6],
        timezone: 'Asia/Karachi',
        focus: 'important emails worth my attention',
      },
      clock,
    );
    clock = iso('2026-11-28T04:00:30Z');
    expect(await sched.tick()).toMatchObject({ briefings: 1 });
    const run = await prisma.agentRun.findFirstOrThrow();
    const msg = (await prisma.message.findFirstOrThrow({ where: { runId: run.id } })).content;
    expect(msg).toBe(focusedBriefingPrompt('important emails worth my attention'));
    expect(msg).toContain('"important emails worth my attention"');
  });

  it('skips a slot that is too old instead of running it late', async () => {
    await upsertBriefing(
      prisma,
      { kind: 'morning', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], timezone: 'Asia/Karachi' },
      clock,
    );
    clock = iso('2026-11-28T09:00:00Z'); // server was down for six hours
    expect(await sched.tick()).toMatchObject({ briefings: 0 });
    expect(await prisma.agentRun.count()).toBe(0);
    expect((await prisma.automation.findFirstOrThrow()).nextRunAt!.getTime()).toBeGreaterThan(
      clock.getTime(),
    );
  });

  it('turns responsibilities into reminders at the right times, once each, and nags when overdue', async () => {
    const { row } = await resp.add({ title: 'Submit thesis form', due: '2026-11-28T18:00' });
    expect((await resp.add({ title: 'submit thesis form', due: '2026-11-28T18:00' })).created).toBe(
      false,
    );
    expect(row.nextFollowUpAt!.toISOString()).toBe('2026-11-27T13:00:00.000Z'); // a day before 18:00 PKT
    clock = iso('2026-11-27T13:00:01Z');
    expect(await sched.tick()).toMatchObject({ followUps: 1 });
    expect(await sched.tick()).toMatchObject({ followUps: 0 });
    clock = iso('2026-11-28T11:00:00Z'); // two hours before
    await sched.tick();
    clock = iso('2026-11-28T13:00:00Z'); // at the due time
    await sched.tick();
    clock = iso('2026-11-28T17:00:01Z'); // four hours overdue
    await sched.tick();
    const ns = await prisma.notification.findMany({ orderBy: { createdAt: 'asc' } });
    expect(ns.map((n) => n.title)).toEqual(['Reminder', 'Reminder', 'Overdue', 'Overdue']);
    expect(ns[0]!.body).toContain('Submit thesis form');
    expect(ns[0]!.body).toContain("Tell me when it's done");
    await resp.complete(row.id);
    clock = iso('2027-01-01T00:00:00Z');
    await sched.tick();
    expect(await prisma.notification.count()).toBe(4); // completed items are never brought up again
  });

  it('snooze moves the next nudge; reschedule restarts the schedule', async () => {
    const { row } = await resp.add({ title: 'Call the bank' });
    expect(await resp.snooze(row.id, '2026-11-30T09:00')).toBe(true);
    expect(
      (
        await prisma.responsibility.findUniqueOrThrow({ where: { id: row.id } })
      ).nextFollowUpAt!.toISOString(),
    ).toBe('2026-11-30T04:00:00.000Z');
    await expect(resp.snooze(row.id, '2026-11-01T09:00')).rejects.toThrow(/future/);
    expect(await resp.reschedule(row.id, '2026-12-10T10:00')).toBe(true);
    expect((await resp.list()).map((r) => r.title)).toEqual(['Call the bank']);
  });
});
