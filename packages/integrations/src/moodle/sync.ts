import { createHash } from 'node:crypto';
import type { AcademicKind, Prisma, PrismaClient } from '@alfred/database';
import { cleanText, htmlToText } from '../google/gmail-parse.js';
import { MoodleError, type MoodleClient } from './client.js';
import * as S from './schemas.js';

export const RESOURCES = [
  'courses',
  'calendar',
  'assignments',
  'quizzes',
  'materials',
  'announcements',
  'grades',
] as const;
export type Resource = (typeof RESOURCES)[number];
export type SyncScope = 'all' | 'deadlines' | { courseId: string };

export interface ResourceResult {
  ok: boolean;
  items: number;
  error?: string;
  unsupported?: boolean;
}
export interface SyncReport {
  ok: boolean;
  /** Some resources or courses failed; everything already stored was kept. */
  partial: boolean;
  scope: string;
  startedAt: string;
  durationMs: number;
  moodleCalls: number;
  moodleMs: number;
  dbMs: number;
  changes: number;
  resources: Partial<Record<Resource, ResourceResult>>;
  /** Set when the whole sync stopped (credentials, web services off...). */
  error?: string;
}

/** Errors after which nothing else can work this run. */
const FATAL = new Set([
  'invalid_login',
  'invalid_token',
  'auth_blocked',
  'webservices_disabled',
  'service_unavailable',
  'action_required',
]);
const ACTIVE_WINDOW_MS = 14 * 86_400_000;
const RECHECK_MS = 24 * 3600_000;
const CALENDAR_PAST_MS = 14 * 86_400_000;
const MAX_CALLS_PER_SYNC = 800;
/** Keys in `data` that change without the record changing (excluded from the content hash). */
const VOLATILE = new Set(['statusCheckedAt', 'cache']);

const sec = (t: number | null | undefined) => (t && t > 0 ? new Date(t * 1000) : null);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
export const moodleText = (html: string | null | undefined, max = 6000) =>
  html ? clip(cleanText(htmlToText(html)).trim(), max) : '';

export interface RecordIn {
  kind: AcademicKind;
  externalId: string;
  courseId: string;
  title: string;
  body?: string | null;
  dueAt?: Date | null;
  openAt?: Date | null;
  closeAt?: Date | null;
  postedAt?: Date | null;
  score?: number | null;
  maxScore?: number | null;
  url?: string | null;
  status?: string | null;
  cmid?: string | null;
  data?: Record<string, unknown>;
  sourceRef: string;
}

const TRACKED = [
  'title',
  'dueAt',
  'openAt',
  'closeAt',
  'status',
  'score',
  'maxScore',
  'url',
] as const;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v ?? null));
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
function hashOf(r: RecordIn): string {
  const data = Object.fromEntries(Object.entries(r.data ?? {}).filter(([k]) => !VOLATILE.has(k)));
  return createHash('sha256')
    .update(
      stable({
        t: r.title,
        b: r.body ?? null,
        d: iso(r.dueAt),
        o: iso(r.openAt),
        c: iso(r.closeAt),
        p: iso(r.postedAt),
        s: r.score ?? null,
        m: r.maxScore ?? null,
        u: r.url ?? null,
        st: r.status ?? null,
        cm: r.cmid ?? null,
        data,
      }),
    )
    .digest('hex')
    .slice(0, 32);
}

interface Course {
  id: string;
  externalId: string;
  code: string | null;
  name: string;
  current: boolean;
  isNew: boolean;
}

/**
 * Pulls the owner's academic data from Moodle into Postgres. Idempotent (stable Moodle ids + content hashes), never
 * deletes on a failed fetch (only a complete listing can mark something removed), and records a RecordChange for
 * every new/changed item: the scheduler turns those into notifications. The first successful sync of a resource is
 * a baseline: its changes are marked as already considered, so historical coursework never floods WhatsApp.
 */
export class MoodleSync {
  private running?: Promise<SyncReport>;
  private dbMs = 0;
  private changes = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly client: MoodleClient,
    private readonly accountId: string,
    private readonly o: {
      now?: () => Date;
      log?: (msg: string, ctx?: Record<string, unknown>) => void;
    } = {},
  ) {}

  private now() {
    return this.o.now?.() ?? new Date();
  }

  /** One sync at a time: a second caller waits for the running one instead of hitting the LMS twice. */
  run(scope: SyncScope = 'all'): Promise<SyncReport> {
    this.running ??= this.doRun(scope).finally(() => (this.running = undefined));
    return this.running;
  }

  get busy() {
    return Boolean(this.running);
  }

  private async db<T>(f: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      return await f();
    } finally {
      this.dbMs += Date.now() - t0;
    }
  }

  private async doRun(scope: SyncScope): Promise<SyncReport> {
    const t0 = Date.now();
    const startedAt = this.now();
    this.client.stats = { calls: 0, ms: 0, retries: 0 };
    this.dbMs = 0;
    this.changes = 0;
    const resources: SyncReport['resources'] = {};
    const states = new Map(
      (
        await this.db(() =>
          this.prisma.syncState.findMany({
            where: { accountId: this.accountId, kind: { startsWith: 'lms.' } },
          }),
        )
      ).map((s) => [s.kind.slice(4), s]),
    );
    const baseline = (r: Resource) => !states.get(r)?.lastSuccessAt;
    let fatal: string | undefined;

    const step = async (r: Resource, f: () => Promise<{ items: number; errors: string[] }>) => {
      if (fatal) return;
      if (this.client.stats.calls > MAX_CALLS_PER_SYNC) {
        resources[r] = { ok: false, items: 0, error: 'request budget for this sync used up' };
        return;
      }
      try {
        const { items, errors } = await f();
        resources[r] = {
          ok: errors.length === 0,
          items,
          ...(errors.length ? { error: errors.slice(0, 3).join('; ') } : {}),
        };
      } catch (e) {
        const m = e instanceof MoodleError ? e : undefined;
        if (m && FATAL.has(m.code)) fatal = m.message;
        resources[r] = {
          ok: false,
          items: 0,
          error: m ? m.message : 'internal error',
          ...(m?.code === 'unsupported_function' ? { unsupported: true } : {}),
        };
        if (!m)
          this.o.log?.('lms sync step failed', {
            resource: r,
            err: e instanceof Error ? e.message : String(e),
          });
      }
    };

    let site: S.SiteInfo | undefined;
    try {
      this.client.resetSite();
      site = await this.client.siteInfo();
    } catch (e) {
      fatal = e instanceof MoodleError ? e.message : 'could not read the LMS site information';
    }

    let courses: Course[] = [];
    const only = typeof scope === 'object' ? scope.courseId : undefined;
    if (site) {
      // A deadlines refresh still needs to know the courses the first time.
      if (scope === 'all' || (scope === 'deadlines' && !(await this.storedCourses()).length))
        await step('courses', async () => ({
          items: (courses = await this.syncCourses(site!.userid)).length,
          errors: [],
        }));
      if (!courses.length) courses = await this.storedCourses();
      if (only) courses = courses.filter((c) => c.id === only || c.externalId === only);
      const active = courses.filter((c) => c.current || only);
      const deep = scope === 'all' || Boolean(only);
      const cal = new Map<string, Date>();
      await step('calendar', () => this.syncCalendar(active, baseline('calendar'), cal, !only));
      await step('assignments', () => this.syncAssignments(active, baseline('assignments'), cal));
      await step('quizzes', () => this.syncQuizzes(active, baseline('quizzes'), cal));
      if (deep) {
        await step('materials', () => this.syncMaterials(active, baseline('materials')));
        await step('announcements', () =>
          this.syncAnnouncements(active, baseline('announcements')),
        );
        await step('grades', () => this.syncGrades(active, site!.userid, baseline('grades')));
      }
    }

    // Per-resource bookkeeping. A course-scoped sync never counts as a complete success of a resource.
    const at = this.now();
    await this.db(async () => {
      for (const [r, res] of Object.entries(resources) as Array<[Resource, ResourceResult]>) {
        const ok = res.ok && !only;
        await this.prisma.syncState.upsert({
          where: { accountId_kind: { accountId: this.accountId, kind: `lms.${r}` } },
          create: {
            accountId: this.accountId,
            kind: `lms.${r}`,
            lastRunAt: at,
            lastSuccessAt: ok ? at : null,
            lastError: res.error?.slice(0, 300) ?? null,
            consecutiveFailures: res.ok ? 0 : 1,
          },
          update: {
            lastRunAt: at,
            ...(ok ? { lastSuccessAt: at } : {}),
            lastError: res.error?.slice(0, 300) ?? null,
            consecutiveFailures: res.ok ? 0 : { increment: 1 },
          },
        });
      }
    });
    const report: SyncReport = {
      ok: !fatal && Object.values(resources).every((r) => r.ok || r.unsupported),
      partial: !fatal && Object.values(resources).some((r) => !r.ok && !r.unsupported),
      scope: typeof scope === 'object' ? 'course' : scope,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - t0,
      moodleCalls: this.client.stats.calls,
      moodleMs: this.client.stats.ms,
      dbMs: this.dbMs,
      changes: this.changes,
      resources,
      ...(fatal ? { error: fatal } : {}),
    };
    await this.db(async () => {
      const a = await this.prisma.integrationAccount.findUniqueOrThrow({
        where: { id: this.accountId },
        select: { config: true },
      });
      await this.prisma.integrationAccount.update({
        where: { id: this.accountId },
        data: {
          lastSyncAt: at,
          ...(report.ok ? { lastSuccessAt: at } : {}),
          config: {
            ...((a.config as Record<string, unknown> | null) ?? {}),
            lastSync: report,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    });
    this.o.log?.('lms sync finished', {
      ok: report.ok,
      partial: report.partial,
      scope: report.scope,
      durationMs: report.durationMs,
      moodleCalls: report.moodleCalls,
      moodleMs: report.moodleMs,
      dbMs: report.dbMs,
      changes: report.changes,
    });
    return report;
  }

  // ------------------------------------------------------------------ courses

  private async storedCourses(): Promise<Course[]> {
    return (
      await this.db(() =>
        this.prisma.academicCourse.findMany({
          where: { accountId: this.accountId, removedAt: null },
          select: { id: true, externalId: true, code: true, name: true, current: true },
        }),
      )
    ).map((c) => ({ ...c, isNew: false }));
  }

  private async syncCourses(userid: number): Promise<Course[]> {
    const now = this.now();
    const list = await this.client.call(
      'core_enrol_get_users_courses',
      { userid, returnusercount: 0 },
      S.UserCourses,
    );
    let inProgress: Set<number> | undefined;
    if (this.client.supports('core_course_get_enrolled_courses_by_timeline_classification')) {
      const ids = new Set<number>();
      for (const classification of ['inprogress', 'hidden']) {
        const t = await this.client
          .call(
            'core_course_get_enrolled_courses_by_timeline_classification',
            { classification, limit: 0, offset: 0 },
            S.TimelineCourses,
          )
          .catch(() => undefined);
        if (!t) {
          if (classification === 'inprogress') break;
          continue;
        }
        if (classification === 'inprogress') t.courses.forEach((c) => ids.add(c.id));
        else t.courses.forEach((c) => ids.add(-c.id)); // hidden from the dashboard: decide by dates below
      }
      if (ids.size) inProgress = ids;
    }
    const byDates = (c: S.UserCourse) =>
      c.visible !== 0 &&
      !c.completed &&
      (!c.startdate || c.startdate * 1000 <= now.getTime()) &&
      (!c.enddate || c.enddate * 1000 > now.getTime());
    const teachers = new Map<number, string[]>();
    if (list.length && this.client.supports('core_course_get_courses_by_field')) {
      const r = await this.client
        .call(
          'core_course_get_courses_by_field',
          { field: 'ids', value: list.map((c) => c.id).join(',') },
          S.CoursesByField,
        )
        .catch(() => undefined);
      r?.courses.forEach((c) =>
        teachers.set(
          c.id,
          (c.contacts ?? [])
            .map((x) => x.fullname)
            .filter(Boolean)
            .slice(0, 6),
        ),
      );
    }
    return this.db(async () => {
      const existing = new Map(
        (
          await this.prisma.academicCourse.findMany({
            where: { accountId: this.accountId },
            select: { id: true, externalId: true },
          })
        ).map((c) => [c.externalId, c.id]),
      );
      const out: Course[] = [];
      for (const c of list) {
        const current = inProgress
          ? inProgress.has(c.id) || (inProgress.has(-c.id) && byDates(c))
          : byDates(c);
        const fields = {
          code: c.shortname || null,
          name: c.fullname || c.shortname || `Course ${c.id}`,
          startAt: sec(c.startdate),
          endAt: sec(c.enddate),
          current,
          teachers: teachers.get(c.id) ?? [],
          progress: typeof c.progress === 'number' ? Math.round(c.progress) : null,
          lastSeenAt: now,
          removedAt: null,
        };
        const row = await this.prisma.academicCourse.upsert({
          where: { accountId_externalId: { accountId: this.accountId, externalId: String(c.id) } },
          create: { accountId: this.accountId, externalId: String(c.id), ...fields },
          update: fields,
          select: { id: true },
        });
        out.push({
          id: row.id,
          externalId: String(c.id),
          code: fields.code,
          name: fields.name,
          current,
          isNew: !existing.has(String(c.id)),
        });
      }
      // A complete listing without a course: unenrolled or the course was removed. Its data stays, flagged.
      await this.prisma.academicCourse.updateMany({
        where: {
          accountId: this.accountId,
          removedAt: null,
          externalId: { notIn: list.map((c) => String(c.id)) },
        },
        data: { removedAt: now, current: false },
      });
      return out;
    });
  }

  // ------------------------------------------------------------------ records

  /**
   * Upsert a batch of records of one kind and source. `complete` = this batch is everything that exists for these
   * courses, so a missing record really was removed upstream.
   */
  private async save(
    items: RecordIn[],
    o: {
      kind: AcademicKind;
      sourceRef: string;
      courseIds: string[];
      complete: boolean;
      baseline: boolean;
      newCourses?: Set<string>;
    },
  ): Promise<number> {
    if (!o.courseIds.length) return 0;
    const now = this.now();
    return this.db(async () => {
      const existing = await this.prisma.academicRecord.findMany({
        where: {
          accountId: this.accountId,
          kind: o.kind,
          sourceRef: o.sourceRef,
          courseId: { in: o.courseIds },
        },
      });
      const byId = new Map(existing.map((r) => [r.externalId, r]));
      // Records of the same kind may come from another source (e.g. a feedback file); look those up too.
      const others = new Map(
        (
          await this.prisma.academicRecord.findMany({
            where: {
              accountId: this.accountId,
              kind: o.kind,
              externalId: { in: items.map((i) => i.externalId).filter((x) => !byId.has(x)) },
            },
          })
        ).map((r) => [r.externalId, r]),
      );
      const seen = new Set<string>();
      const create: Prisma.AcademicRecordCreateManyInput[] = [];
      const unchanged: string[] = [];
      const changes: Prisma.RecordChangeCreateManyInput[] = [];
      for (const it of items) {
        if (seen.has(it.externalId)) continue;
        seen.add(it.externalId);
        const prev = byId.get(it.externalId) ?? others.get(it.externalId);
        // Alfred's own cache of a downloaded file survives a sync while the file is unchanged.
        const prevData = (prev?.data as Record<string, unknown> | null) ?? {};
        const data = { ...(it.data ?? {}) };
        if (
          prevData.cache &&
          (prevData.cache as { version?: string }).version === fileVersion(data)
        )
          data.cache = prevData.cache;
        const rec = { ...it, data };
        const hash = hashOf(rec);
        const row = {
          title: clip(rec.title, 300),
          body: rec.body ?? null,
          dueAt: rec.dueAt ?? null,
          openAt: rec.openAt ?? null,
          closeAt: rec.closeAt ?? null,
          postedAt: rec.postedAt ?? null,
          score: rec.score ?? null,
          maxScore: rec.maxScore ?? null,
          url: rec.url ?? null,
          status: rec.status ?? null,
          cmid: rec.cmid ?? null,
          data: data as Prisma.InputJsonValue,
          sourceRef: rec.sourceRef,
          courseId: rec.courseId,
          contentHash: hash,
          lastSeenAt: now,
        };
        const quiet = o.baseline || Boolean(o.newCourses?.has(rec.courseId));
        if (!prev) {
          create.push({
            accountId: this.accountId,
            kind: o.kind,
            externalId: rec.externalId,
            ...row,
            lastChangedAt: now,
          });
          continue;
        }
        if (prev.contentHash === hash && !prev.removedAt) {
          unchanged.push(prev.id);
          // volatile fields (status check time, cache) still need writing
          if (stable(prevData) !== stable(data))
            await this.prisma.academicRecord.update({
              where: { id: prev.id },
              data: { data: data as Prisma.InputJsonValue },
            });
          continue;
        }
        const diff: Record<string, [unknown, unknown]> = {};
        for (const f of TRACKED) {
          const a = iso((prev as Record<string, unknown>)[f]);
          const b = iso((row as Record<string, unknown>)[f]);
          if (a !== b) diff[f] = [a, b];
        }
        await this.prisma.academicRecord.update({
          where: { id: prev.id },
          data: { ...row, removedAt: null, lastChangedAt: now },
        });
        changes.push({
          recordId: prev.id,
          change: prev.removedAt ? 'RESTORED' : 'UPDATED',
          diff: diff as Prisma.InputJsonValue,
          notifiedAt: quiet || prev.removedAt ? now : null,
        });
      }
      if (create.length) {
        const made = await this.prisma.academicRecord.createManyAndReturn({
          data: create,
          select: { id: true, courseId: true },
        });
        for (const m of made)
          changes.push({
            recordId: m.id,
            change: 'CREATED',
            notifiedAt: o.baseline || o.newCourses?.has(m.courseId) ? now : null,
          });
      }
      if (unchanged.length)
        await this.prisma.academicRecord.updateMany({
          where: { id: { in: unchanged } },
          data: { lastSeenAt: now },
        });
      if (o.complete) {
        const gone = existing.filter((r) => !seen.has(r.externalId) && !r.removedAt);
        if (gone.length) {
          await this.prisma.academicRecord.updateMany({
            where: { id: { in: gone.map((r) => r.id) } },
            data: { removedAt: now },
          });
          for (const g of gone)
            changes.push({ recordId: g.id, change: 'REMOVED', notifiedAt: now });
        }
      }
      if (changes.length) await this.prisma.recordChange.createMany({ data: changes });
      this.changes += changes.length;
      return seen.size;
    });
  }

  private async existing(kind: AcademicKind, courseIds: string[]) {
    return new Map(
      (
        await this.db(() =>
          this.prisma.academicRecord.findMany({
            where: { accountId: this.accountId, kind, courseId: { in: courseIds } },
            select: { externalId: true, status: true, dueAt: true, score: true, data: true },
          }),
        )
      ).map((r) => [r.externalId, r]),
    );
  }

  // ------------------------------------------------------------------ calendar

  private async syncCalendar(
    courses: Course[],
    baseline: boolean,
    cal: Map<string, Date>,
    complete: boolean,
  ) {
    const byExt = new Map(courses.map((c) => [c.externalId, c]));
    const from = Math.floor((this.now().getTime() - CALENDAR_PAST_MS) / 1000);
    const r = await this.client.call(
      'core_calendar_get_action_events_by_timesort',
      { timesortfrom: from, limitnum: 50 },
      S.ActionEvents,
    );
    const items: RecordIn[] = [];
    for (const e of r.events) {
      const when = sec(e.timesort ?? e.timestart);
      if (!when) continue;
      // The calendar reflects per-user overrides: it is the deadline Moodle shows the student.
      if ((e.modulename === 'assign' || e.modulename === 'quiz') && e.instance) {
        const key = `${e.modulename}:${e.instance}`;
        if (e.modulename === 'assign' || e.eventtype === 'close') cal.set(key, when);
        continue;
      }
      const course = e.course ? byExt.get(String(e.course.id)) : undefined;
      if (!course) continue;
      items.push({
        kind: 'EVENT',
        externalId: `event:${e.id}`,
        courseId: course.id,
        title: e.name || 'Calendar event',
        dueAt: when,
        status: null,
        data: { module: e.modulename ?? null, eventType: e.eventtype },
        sourceRef: 'core_calendar_get_action_events_by_timesort',
      });
    }
    // A full page may have more behind it: then absence proves nothing.
    const n = await this.save(items, {
      kind: 'EVENT',
      sourceRef: 'core_calendar_get_action_events_by_timesort',
      courseIds: courses.map((c) => c.id),
      complete: complete && r.events.length < 50,
      baseline,
    });
    return { items: n, errors: [] };
  }

  // ------------------------------------------------------------------ assignments

  private async syncAssignments(courses: Course[], baseline: boolean, cal: Map<string, Date>) {
    if (!courses.length) return { items: 0, errors: [] };
    const byExt = new Map(courses.map((c) => [c.externalId, c]));
    const r = await this.client.call(
      'mod_assign_get_assignments',
      { courseids: courses.map((c) => Number(c.externalId)) },
      S.Assignments,
    );
    const ids = courses.map((c) => c.id);
    const prev = await this.existing('ASSIGNMENT', ids);
    const now = this.now();
    const errors: string[] = [];
    const items: RecordIn[] = [];
    const files: RecordIn[] = [];
    const feedbackFiles: RecordIn[] = [];
    const newCourses = new Set(courses.filter((c) => c.isNew).map((c) => c.id));
    const jobs: Array<Promise<void>> = [];
    for (const c of r.courses) {
      const course = byExt.get(String(c.id));
      if (!course) continue;
      for (const a of c.assignments) {
        const ext = `assign:${a.id}`;
        const old = prev.get(ext);
        const oldData = (old?.data as Record<string, unknown> | null) ?? {};
        const apiDue = sec(a.duedate);
        const due = cal.get(ext) ?? apiDue;
        const attachments = (a.introattachments ?? []).filter((f) => f.fileurl);
        for (const f of attachments)
          files.push(
            fileRecord(
              f,
              course.id,
              `assignfile:${a.id}:${f.filepath ?? '/'}${f.filename}`,
              `Assignment: ${a.name}`,
              a.name,
              String(a.cmid),
              'mod_assign_get_assignments',
              { assignment: ext },
            ),
          );
        const base: RecordIn = {
          kind: 'ASSIGNMENT',
          externalId: ext,
          courseId: course.id,
          title: a.name || 'Assignment',
          body: moodleText(a.intro),
          openAt: sec(a.allowsubmissionsfromdate),
          dueAt: due,
          closeAt: sec(a.cutoffdate),
          maxScore: a.grade && a.grade > 0 ? a.grade : null,
          cmid: String(a.cmid),
          sourceRef: 'mod_assign_get_assignments',
          data: {
            ...oldData,
            apiDueAt: apiDue?.toISOString() ?? null,
            attachments: attachments.length,
          },
          status: old?.status ?? 'unknown',
          score: old?.score ?? null,
        };
        delete (base.data as Record<string, unknown>).cache;
        items.push(base);
        // Submission status: always for live assignments, daily for old ones (feedback can arrive late).
        const checked =
          typeof oldData.statusCheckedAt === 'string' ? Date.parse(oldData.statusCheckedAt) : 0;
        const live = !due || due.getTime() > now.getTime() - ACTIVE_WINDOW_MS;
        const need =
          !old || old.status === 'unknown' || live || now.getTime() - checked > RECHECK_MS;
        if (!need) continue;
        if (!this.client.supports('mod_assign_get_submission_status')) {
          base.status = 'unknown';
          continue;
        }
        jobs.push(
          this.client
            .call('mod_assign_get_submission_status', { assignid: a.id }, S.SubmissionStatus)
            .then((st) => {
              const s = submissionOf(st, a);
              base.status = s.status;
              base.dueAt =
                s.extensionDueAt && (!due || s.extensionDueAt > due) ? s.extensionDueAt : due;
              base.score = s.score;
              base.data = {
                ...base.data,
                submittedAt: s.submittedAt?.toISOString() ?? null,
                extensionDueAt: s.extensionDueAt?.toISOString() ?? null,
                gradingStatus: s.gradingStatus,
                gradeDisplay: s.gradeDisplay,
                gradedAt: s.gradedAt?.toISOString() ?? null,
                feedback: s.feedback,
                statusCheckedAt: now.toISOString(),
              };
              for (const f of s.feedbackFiles)
                feedbackFiles.push(
                  fileRecord(
                    f,
                    course.id,
                    `feedback:${a.id}:${f.filepath ?? '/'}${f.filename}`,
                    `Feedback: ${a.name}`,
                    a.name,
                    String(a.cmid),
                    'mod_assign_get_submission_status',
                    { assignment: ext },
                  ),
                );
            })
            .catch((e: unknown) => {
              if (e instanceof MoodleError && FATAL.has(e.code)) throw e;
              // Keep the last known status; it is only "unknown" if we never had one.
              errors.push(
                `status of "${clip(a.name, 40)}": ${e instanceof Error ? e.message : 'failed'}`,
              );
            }),
        );
      }
    }
    await Promise.all(jobs);
    const n = await this.save(items, {
      kind: 'ASSIGNMENT',
      sourceRef: 'mod_assign_get_assignments',
      courseIds: ids,
      complete: true,
      baseline,
      newCourses,
    });
    await this.save(files, {
      kind: 'MATERIAL',
      sourceRef: 'mod_assign_get_assignments',
      courseIds: ids,
      complete: true,
      baseline,
      newCourses,
    });
    await this.save(feedbackFiles, {
      kind: 'MATERIAL',
      sourceRef: 'mod_assign_get_submission_status',
      courseIds: ids,
      complete: false,
      baseline,
      newCourses,
    });
    return { items: n, errors };
  }

  // ------------------------------------------------------------------ quizzes

  private async syncQuizzes(courses: Course[], baseline: boolean, cal: Map<string, Date>) {
    if (!courses.length) return { items: 0, errors: [] };
    const byExt = new Map(courses.map((c) => [c.externalId, c]));
    const r = await this.client.call(
      'mod_quiz_get_quizzes_by_courses',
      { courseids: courses.map((c) => Number(c.externalId)) },
      S.Quizzes,
    );
    const ids = courses.map((c) => c.id);
    const prev = await this.existing('QUIZ', ids);
    const now = this.now();
    const errors: string[] = [];
    const items: RecordIn[] = [];
    const jobs: Array<Promise<void>> = [];
    for (const q of r.quizzes) {
      const course = byExt.get(String(q.course));
      if (!course) continue;
      const ext = `quiz:${q.id}`;
      const old = prev.get(ext);
      const oldData = (old?.data as Record<string, unknown> | null) ?? {};
      const close = cal.get(ext) ?? sec(q.timeclose);
      const rec: RecordIn = {
        kind: 'QUIZ',
        externalId: ext,
        courseId: course.id,
        title: q.name || 'Quiz',
        body: moodleText(q.intro, 3000),
        openAt: sec(q.timeopen),
        dueAt: close,
        maxScore: q.grade && q.grade > 0 ? q.grade : null,
        cmid: String(q.coursemodule),
        sourceRef: 'mod_quiz_get_quizzes_by_courses',
        status: old?.status ?? 'unknown',
        score: old?.score ?? null,
        data: {
          timeLimitMinutes: q.timelimit ? Math.round(q.timelimit / 60) : null,
          attemptsAllowed: q.attempts || null,
          attemptsUsed: oldData.attemptsUsed ?? null,
          statusCheckedAt: oldData.statusCheckedAt ?? null,
        },
      };
      items.push(rec);
      const checked =
        typeof oldData.statusCheckedAt === 'string' ? Date.parse(oldData.statusCheckedAt) : 0;
      const live = !close || close.getTime() > now.getTime() - ACTIVE_WINDOW_MS;
      if (!(!old || old.status === 'unknown' || live || now.getTime() - checked > RECHECK_MS))
        continue;
      if (!this.client.supports('mod_quiz_get_user_attempts')) continue;
      jobs.push(
        (async () => {
          const at = await this.client.call(
            'mod_quiz_get_user_attempts',
            { quizid: q.id, status: 'all', includepreviews: 0 },
            S.QuizAttempts,
          );
          const finished = at.attempts.filter((x) => x.state === 'finished');
          rec.status = finished.length
            ? 'finished'
            : at.attempts.some((x) => x.state === 'inprogress' || x.state === 'overdue')
              ? 'inprogress'
              : 'none';
          rec.data = {
            ...rec.data,
            attemptsUsed: at.attempts.length,
            statusCheckedAt: now.toISOString(),
          };
          if (finished.length && this.client.supports('mod_quiz_get_user_best_grade')) {
            const g = await this.client
              .call('mod_quiz_get_user_best_grade', { quizid: q.id }, S.BestGrade)
              .catch(() => undefined);
            rec.score = g?.hasgrade && typeof g.grade === 'number' ? g.grade : null;
          }
        })().catch((e: unknown) => {
          if (e instanceof MoodleError && FATAL.has(e.code)) throw e;
          errors.push(
            `attempts of "${clip(q.name, 40)}": ${e instanceof Error ? e.message : 'failed'}`,
          );
        }),
      );
    }
    await Promise.all(jobs);
    const newCourses = new Set(courses.filter((c) => c.isNew).map((c) => c.id));
    const n = await this.save(items, {
      kind: 'QUIZ',
      sourceRef: 'mod_quiz_get_quizzes_by_courses',
      courseIds: ids,
      complete: true,
      baseline,
      newCourses,
    });
    return { items: n, errors };
  }

  // ------------------------------------------------------------------ materials

  private async syncMaterials(courses: Course[], baseline: boolean) {
    const errors: string[] = [];
    let total = 0;
    const now = this.now();
    for (const course of courses) {
      if (this.client.stats.calls > MAX_CALLS_PER_SYNC) {
        errors.push('request budget for this sync used up');
        break;
      }
      try {
        const row = await this.db(() =>
          this.prisma.academicCourse.findUniqueOrThrow({
            where: { id: course.id },
            select: { contentsSyncedAt: true },
          }),
        );
        // Incremental: skip a course whose contents Moodle says did not change (full re-read at least every 6 h).
        const since = row.contentsSyncedAt;
        if (
          since &&
          now.getTime() - since.getTime() < 6 * 3600_000 &&
          this.client.supports('core_course_get_updates_since')
        ) {
          const u = await this.client.call(
            'core_course_get_updates_since',
            { courseid: Number(course.externalId), since: Math.floor(since.getTime() / 1000) - 60 },
            S.UpdatesSince,
          );
          if (!u.instances?.length) continue;
        }
        const sections = await this.client.call(
          'core_course_get_contents',
          { courseid: Number(course.externalId) },
          S.CourseContents,
        );
        const items: RecordIn[] = [];
        for (const s of sections) {
          if (s.uservisible === false) continue;
          const section = s.name || `Section ${s.section ?? ''}`.trim();
          for (const m of s.modules ?? []) {
            if (m.uservisible === false) continue;
            if (m.modname === 'url') {
              const link = m.contents?.find((x) => x.type === 'url')?.fileurl;
              if (link)
                items.push({
                  kind: 'MATERIAL',
                  externalId: `url:${m.id}`,
                  courseId: course.id,
                  title: m.name,
                  body: `${section} · link`,
                  url: safeLink(link),
                  cmid: String(m.id),
                  sourceRef: 'core_course_get_contents',
                  data: { section, module: m.name, modname: 'url' },
                });
              continue;
            }
            if (!['resource', 'folder', 'page', 'book', 'imscp'].includes(m.modname)) continue;
            const fs = (m.contents ?? []).filter((x) => x.type === 'file' && x.fileurl);
            for (const f of fs)
              items.push(
                fileRecord(
                  f,
                  course.id,
                  `file:${m.id}:${f.filepath ?? '/'}${f.filename}`,
                  section,
                  fs.length === 1 ? m.name : `${m.name} / ${f.filename}`,
                  String(m.id),
                  'core_course_get_contents',
                  { modname: m.modname },
                ),
              );
          }
        }
        total += await this.save(items, {
          kind: 'MATERIAL',
          sourceRef: 'core_course_get_contents',
          courseIds: [course.id],
          complete: true,
          baseline,
          newCourses: course.isNew ? new Set([course.id]) : undefined,
        });
        await this.db(() =>
          this.prisma.academicCourse.update({
            where: { id: course.id },
            data: { contentsSyncedAt: now },
          }),
        );
      } catch (e) {
        if (e instanceof MoodleError && (FATAL.has(e.code) || e.code === 'unsupported_function'))
          throw e;
        errors.push(`${course.code ?? course.name}: ${e instanceof Error ? e.message : 'failed'}`);
      }
    }
    return { items: total, errors };
  }

  // ------------------------------------------------------------------ announcements

  private async syncAnnouncements(courses: Course[], baseline: boolean) {
    if (!courses.length) return { items: 0, errors: [] };
    const byExt = new Map(courses.map((c) => [c.externalId, c]));
    const forums = await this.client.call(
      'mod_forum_get_forums_by_courses',
      { courseids: courses.map((c) => Number(c.externalId)) },
      S.Forums,
    );
    // Only announcement (news) forums: general discussion forums hold other students' posts, which Alfred does not collect.
    const news = forums.filter((f) => f.type === 'news' && byExt.has(String(f.course)));
    const errors: string[] = [];
    const items: RecordIn[] = [];
    const files: RecordIn[] = [];
    const fn = this.client.supports('mod_forum_get_forum_discussions')
      ? 'mod_forum_get_forum_discussions'
      : 'mod_forum_get_forum_discussions_paginated';
    await Promise.all(
      news.map(async (f) => {
        const course = byExt.get(String(f.course))!;
        try {
          const params =
            fn === 'mod_forum_get_forum_discussions'
              ? { forumid: f.id, sortorder: 1, page: 0, perpage: 10 }
              : {
                  forumid: f.id,
                  sortby: 'timemodified',
                  sortdirection: 'DESC',
                  page: 0,
                  perpage: 10,
                };
          const r = await this.client.call(fn, params, S.Discussions);
          for (const d of r.discussions) {
            const ext = `discussion:${d.discussion}`;
            items.push({
              kind: 'ANNOUNCEMENT',
              externalId: ext,
              courseId: course.id,
              title: d.subject || d.name || 'Announcement',
              body: moodleText(d.message, 4000),
              postedAt: sec(d.created ?? d.timemodified),
              sourceRef: 'mod_forum',
              data: {
                forum: f.name,
                author: d.userfullname ?? null,
                modifiedAt: sec(d.modified ?? d.timemodified)?.toISOString() ?? null,
              },
            });
            if (Array.isArray(d.attachments))
              for (const a of d.attachments.filter((x) => x.fileurl))
                files.push(
                  fileRecord(
                    a,
                    course.id,
                    `forumfile:${d.discussion}:${a.filepath ?? '/'}${a.filename}`,
                    `Announcement: ${d.subject ?? ''}`,
                    a.filename,
                    f.cmid ? String(f.cmid) : null,
                    'mod_forum',
                    { announcement: ext },
                  ),
                );
          }
        } catch (e) {
          if (e instanceof MoodleError && (FATAL.has(e.code) || e.code === 'unsupported_function'))
            throw e;
          errors.push(
            `${course.code ?? course.name}: ${e instanceof Error ? e.message : 'failed'}`,
          );
        }
      }),
    );
    const ids = courses.map((c) => c.id);
    const newCourses = new Set(courses.filter((c) => c.isNew).map((c) => c.id));
    // Only the newest page of each forum is read, so nothing absent from it counts as removed.
    const n = await this.save(items, {
      kind: 'ANNOUNCEMENT',
      sourceRef: 'mod_forum',
      courseIds: ids,
      complete: false,
      baseline,
      newCourses,
    });
    await this.save(files, {
      kind: 'MATERIAL',
      sourceRef: 'mod_forum',
      courseIds: ids,
      complete: false,
      baseline,
      newCourses,
    });
    return { items: n, errors };
  }

  // ------------------------------------------------------------------ grades

  private async syncGrades(courses: Course[], userid: number, baseline: boolean) {
    const errors: string[] = [];
    let total = 0;
    await Promise.all(
      courses.map(async (course) => {
        try {
          const r = await this.client.call(
            'gradereport_user_get_grade_items',
            { courseid: Number(course.externalId), userid },
            S.GradeItems,
          );
          const items: RecordIn[] = [];
          for (const g of r.usergrades[0]?.gradeitems ?? []) {
            if (g.itemtype === 'category') continue;
            const hidden = Boolean(g.gradeishidden);
            const graded = !hidden && typeof g.graderaw === 'number';
            items.push({
              kind: 'GRADE',
              externalId: `grade:${course.externalId}:${g.id}`,
              courseId: course.id,
              title: g.itemtype === 'course' ? 'Course total' : g.itemname || 'Grade item',
              // Never a number for a hidden or ungraded item: unpublished is not zero.
              status: hidden ? 'hidden' : graded ? 'graded' : 'not_graded',
              score: graded ? g.graderaw! : null,
              maxScore: g.grademax ?? null,
              postedAt: graded ? sec(g.gradedategraded) : null,
              cmid: g.cmid ? String(g.cmid) : null,
              sourceRef: 'gradereport_user_get_grade_items',
              data: {
                itemType: g.itemtype,
                module: g.itemmodule ?? null,
                display: graded ? (g.gradeformatted ?? null) : null,
                percentage: graded ? (g.percentageformatted ?? null) : null,
                feedback: graded ? moodleText(g.feedback, 1000) || null : null,
              },
            });
          }
          total += await this.save(items, {
            kind: 'GRADE',
            sourceRef: 'gradereport_user_get_grade_items',
            courseIds: [course.id],
            complete: true,
            baseline,
            newCourses: course.isNew ? new Set([course.id]) : undefined,
          });
        } catch (e) {
          if (e instanceof MoodleError && (FATAL.has(e.code) || e.code === 'unsupported_function'))
            throw e;
          errors.push(
            `${course.code ?? course.name}: ${e instanceof Error ? e.message : 'failed'}`,
          );
        }
      }),
    );
    return { items: total, errors };
  }
}

/** Version of a file as Moodle reports it: a changed file gets a new download. */
export function fileVersion(data: Record<string, unknown>): string {
  return `${String(data.timemodified ?? '')}:${String(data.size ?? '')}`;
}

/** Only ordinary web links are kept for links; anything else (javascript:, data:...) is dropped. */
function safeLink(u: string): string | null {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString().slice(0, 1000) : null;
  } catch {
    return null;
  }
}

function fileRecord(
  f: S.MoodleFile,
  courseId: string,
  externalId: string,
  section: string,
  title: string,
  cmid: string | null,
  sourceRef: string,
  extra: Record<string, unknown>,
): RecordIn {
  return {
    kind: 'MATERIAL',
    externalId: clip(externalId, 500),
    courseId,
    title: title || f.filename,
    body: `${section} · ${f.filename}`,
    postedAt: sec(f.timemodified),
    cmid,
    sourceRef,
    // The file reference stays server-side: tools return the record id, never this URL.
    data: {
      section,
      filename: f.filename,
      mimeType: f.mimetype ?? null,
      size: f.filesize ?? null,
      timemodified: f.timemodified ?? null,
      fileRef: f.fileurl,
      ...extra,
    },
  };
}

export interface SubmissionView {
  status: 'new' | 'draft' | 'submitted' | 'reopened' | 'offline' | 'unknown';
  submittedAt: Date | null;
  extensionDueAt: Date | null;
  gradingStatus: string | null;
  gradeDisplay: string | null;
  gradedAt: Date | null;
  score: number | null;
  feedback: string | null;
  feedbackFiles: S.MoodleFile[];
}

/** The owner's own submission and feedback, as Moodle reports them. Nothing is inferred from dates. */
export function submissionOf(
  st: S.SubmissionStatus,
  a: Pick<S.Assignment, 'nosubmissions'>,
): SubmissionView {
  const la = st.lastattempt;
  const sub = la?.teamsubmission?.status ? la.teamsubmission : la?.submission;
  const raw = sub?.status;
  const status: SubmissionView['status'] = !la
    ? 'unknown'
    : a.nosubmissions || la.submissionsenabled === false
      ? 'offline'
      : raw === 'draft' || raw === 'submitted' || raw === 'reopened'
        ? raw
        : 'new';
  const fb = st.feedback;
  const g = fb?.grade?.grade;
  const num =
    typeof g === 'number'
      ? g
      : typeof g === 'string' && g.trim() !== '' && Number.isFinite(Number(g))
        ? Number(g)
        : null;
  const comments = (fb?.plugins ?? [])
    .flatMap((p) => p.editorfields ?? [])
    .map((e) => moodleText(e.text, 1500))
    .filter(Boolean)
    .join('\n');
  return {
    status,
    submittedAt: status === 'submitted' ? sec(sub?.timemodified) : null,
    extensionDueAt: sec(la?.extensionduedate),
    gradingStatus: la?.gradingstatus ?? null,
    gradeDisplay: fb?.gradefordisplay ? moodleText(fb.gradefordisplay, 100) : null,
    gradedAt: sec(fb?.gradeddate),
    // A negative grade is Moodle's "no grade" marker, not a mark.
    score: num !== null && num >= 0 ? num : null,
    feedback: comments || null,
    feedbackFiles: (fb?.plugins ?? [])
      .flatMap((p) => (p.fileareas ?? []).flatMap((fa) => fa.files ?? []))
      .filter((f) => f.fileurl),
  };
}

export type DisplayStatus =
  | 'submitted'
  | 'submitted_late'
  | 'draft'
  | 'not_submitted'
  | 'overdue'
  | 'no_deadline'
  | 'no_online_submission'
  | 'unknown';

/** Display status of an assignment at `now`, derived from the stored per-user state. Passing a deadline never completes anything. */
export function assignmentStatus(
  r: { status: string | null; dueAt: Date | null; data: unknown },
  now: Date,
): DisplayStatus {
  const s = r.status ?? 'unknown';
  if (s === 'unknown') return 'unknown';
  if (s === 'offline') return 'no_online_submission';
  if (s === 'submitted') {
    const at = (r.data as { submittedAt?: string } | null)?.submittedAt;
    return r.dueAt && at && Date.parse(at) > r.dueAt.getTime() ? 'submitted_late' : 'submitted';
  }
  if (s === 'draft') return 'draft';
  if (!r.dueAt) return 'no_deadline';
  return r.dueAt.getTime() < now.getTime() ? 'overdue' : 'not_submitted';
}

export type QuizStatus =
  'finished' | 'in_progress' | 'not_attempted' | 'closed_not_attempted' | 'unknown';
export function quizStatus(
  r: { status: string | null; dueAt: Date | null },
  now: Date,
): QuizStatus {
  if (r.status === 'finished') return 'finished';
  if (r.status === 'inprogress') return 'in_progress';
  if (r.status === 'none')
    return r.dueAt && r.dueAt < now ? 'closed_not_attempted' : 'not_attempted';
  return 'unknown';
}
