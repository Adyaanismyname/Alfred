import { earliest, wakeable, type PrismaClient, type Wakeable } from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { formatLocal } from '@alfred/toolkit';
import {
  BRIEFING_PROMPTS,
  focusedBriefingPrompt,
  nextBriefingRun,
  type BriefingKind,
} from './briefing.js';
import { nextFollowUp, type FollowUpMode } from './followup.js';

/** Structural ports, so this package does not drag the queue stack into the MCP server image. */
export interface RunStarter {
  start(r: {
    message: string;
    origin: 'scheduler';
    profile?: 'fast' | 'reasoning';
    idempotencyKey?: string;
  }): Promise<{ runId: string; taskId: string }>;
}
export interface Notifier {
  notify(n: {
    kind: string;
    dedupeKey: string;
    title: string;
    body: string;
    urgent?: boolean;
    data?: unknown;
  }): Promise<unknown>;
}

export interface SchedulerDeps {
  prisma: PrismaClient;
  runs: RunStarter;
  notifications: Notifier;
  timezone: string;
  log?: Logger;
  now?: () => Date;
}

interface BriefingConfig {
  briefing: BriefingKind;
  time: string;
  days: number[];
  /** What the owner asked this briefing to focus on, in their words (passed to the model as their request). */
  focus?: string;
}

/**
 * Time-driven work, independent of whether any client is connected: scheduled briefings become agent runs, and
 * responsibilities due for a nudge become notifications. Every action is idempotent (run idempotency keys,
 * notification dedupe keys), so a restart or a repeated tick never repeats anything.
 */
export class Scheduler {
  private w: Wakeable | undefined;
  constructor(private readonly d: SchedulerDeps) {}
  private now() {
    return this.d.now?.() ?? new Date();
  }

  async tick(): Promise<{ briefings: number; followUps: number }> {
    return { briefings: await this.runBriefings(), followUps: await this.followUps() };
  }

  private async runBriefings(): Promise<number> {
    const now = this.now();
    const due = await this.d.prisma.automation.findMany({
      where: { enabled: true, status: 'ACTIVE', kind: 'briefing', nextRunAt: { lte: now } },
      take: 10,
    });
    let started = 0;
    for (const a of due) {
      const cfg = a.config as unknown as BriefingConfig;
      const slot = a.nextRunAt!;
      const next = nextBriefingRun({ time: cfg.time, days: cfg.days, timezone: a.timezone }, now);
      // Claim the slot first: only one tick can advance it, so a slot is never run twice.
      const claimed = await this.d.prisma.automation.updateMany({
        where: { id: a.id, nextRunAt: slot },
        data: { nextRunAt: next, lastRunAt: now },
      });
      if (claimed.count !== 1) continue;
      const lateMin = (now.getTime() - slot.getTime()) / 60_000;
      if (lateMin > a.catchUpMinutes) {
        this.d.log?.warn(
          { automation: a.name, lateMin: Math.round(lateMin) },
          'briefing slot missed; skipped',
        );
        continue;
      }
      const run = await this.d.runs.start({
        message: cfg.focus ? focusedBriefingPrompt(cfg.focus) : BRIEFING_PROMPTS[cfg.briefing],
        origin: 'scheduler',
        profile: 'reasoning',
        idempotencyKey: `auto:${a.id}:${slot.toISOString()}`,
      });
      await this.d.prisma.automation.update({
        where: { id: a.id },
        data: { lastTaskId: run.taskId },
      });
      started++;
    }
    return started;
  }

  private async followUps(): Promise<number> {
    const now = this.now();
    const due = await this.d.prisma.responsibility.findMany({
      where: { status: 'OPEN', nextFollowUpAt: { lte: now } },
      orderBy: { nextFollowUpAt: 'asc' },
      take: 20,
    });
    for (const r of due) {
      const overdue = r.dueAt !== null && r.dueAt <= now;
      const when = r.dueAt ? ` (due ${formatLocal(r.dueAt, this.d.timezone)})` : '';
      await this.d.notifications.notify({
        kind: 'followup.responsibility',
        dedupeKey: `resp:${r.id}:${r.followUpCount}`,
        title: overdue ? 'Overdue' : 'Reminder',
        body: `${r.title}${when}${r.details ? `\n${r.details}` : ''}\nTell me when it's done, or when you want another nudge.`,
        urgent: overdue,
        data: { responsibilityId: r.id },
      });
      const count = r.followUpCount + 1;
      await this.d.prisma.responsibility.update({
        where: { id: r.id },
        data: {
          followUpCount: count,
          lastFollowUpAt: now,
          nextFollowUpAt: nextFollowUp(
            { dueAt: r.dueAt, followUpCount: count, mode: r.followUpMode as FollowUpMode },
            now,
          ),
        },
      });
    }
    return due.length;
  }

  /** The next briefing slot or follow-up, whichever comes first; null when nothing is scheduled. */
  async nextDueAt(): Promise<Date | null> {
    const [a, r] = await Promise.all([
      this.d.prisma.automation.findFirst({
        where: { enabled: true, status: 'ACTIVE', kind: 'briefing', nextRunAt: { not: null } },
        orderBy: { nextRunAt: 'asc' },
        select: { nextRunAt: true },
      }),
      this.d.prisma.responsibility.findFirst({
        where: { status: 'OPEN', nextFollowUpAt: { not: null } },
        orderBy: { nextFollowUpAt: 'asc' },
        select: { nextFollowUpAt: true },
      }),
    ]);
    return earliest(a?.nextRunAt, r?.nextFollowUpAt);
  }

  /** A schedule changed (NOTIFY `alfred_schedule`): re-read it. */
  wake() {
    this.w?.wake();
  }

  /** No polling: a timer is armed for the next due time only, and re-armed whenever a schedule changes. */
  start() {
    this.w = wakeable(
      async () => (await this.tick(), this.nextDueAt()),
      (e) => this.d.log?.error({ err: String(e) }, 'scheduler tick failed'),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
  }
}

/** Create or replace the briefing of this kind. Fixed text, owner's timezone, enabled immediately. */
export async function upsertBriefing(
  prisma: PrismaClient,
  a: { kind: BriefingKind; time: string; days: number[]; timezone: string; focus?: string },
  now = new Date(),
) {
  const next = nextBriefingRun({ time: a.time, days: a.days, timezone: a.timezone }, now);
  const cfg: BriefingConfig = {
    briefing: a.kind,
    time: a.time,
    days: a.days,
    ...(a.focus ? { focus: a.focus } : {}),
  };
  const name = `briefing-${a.kind}`;
  const data = {
    kind: 'briefing',
    enabled: true,
    status: 'ACTIVE' as const,
    origin: 'USER' as const,
    scheduleKind: 'CRON' as const,
    cron: `${Number(a.time.slice(3))} ${Number(a.time.slice(0, 2))} * * ${a.days.join(',')}`,
    timezone: a.timezone,
    config: cfg as never,
    nextRunAt: next,
  };
  return prisma.automation.upsert({ where: { name }, create: { name, ...data }, update: data });
}
