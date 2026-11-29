import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AcademicRecord, Prisma } from '@alfred/database';
import {
  assignmentStatus,
  FUNCTION_FEATURES,
  MoodleError,
  quizStatus,
  READ_FUNCTIONS,
  submissionOf,
  SubmissionStatus,
  type Resource,
} from '@alfred/integrations/moodle';
import { readAcademicPrefs, writeAcademicPrefs, type AcademicPrefs } from '@alfred/scheduler';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';
import {
  at,
  clip,
  courseLabel,
  documentRecord,
  ensureDocument,
  freshness,
  isUuid,
  passages,
  resolveCourse,
  type LmsToolDeps,
  type StoredDoc,
} from './lms-store.js';
import { DELIVERY_NOTE, sendFilesToOwner } from './delivery.js';

export type { LmsToolDeps } from './lms-store.js';

const S = z.string();
const N = S.nullable();
const Num = z.number().nullable();
const Fresh = z.object({ syncedAt: N, syncedAtLocal: N, stale: z.boolean(), problem: N });
const course = S.min(1).max(120).describe('course code (e.g. CS101), name words, or course id');

const DEADLINE_AREAS: Resource[] = ['assignments', 'quizzes', 'calendar'];

/** Display status of any dated item, at read time. */
function statusOf(
  r: Pick<AcademicRecord, 'kind' | 'status' | 'dueAt' | 'data'>,
  now: Date,
): string {
  if (r.kind === 'ASSIGNMENT') return assignmentStatus(r, now);
  if (r.kind === 'QUIZ') return quizStatus(r, now);
  return r.dueAt && r.dueAt < now ? 'past' : 'upcoming';
}
const pending = (s: string) =>
  !['submitted', 'submitted_late', 'finished', 'past', 'no_online_submission'].includes(s);

const Item = z.object({
  id: S,
  kind: S,
  course: S,
  title: S,
  status: S,
  dueAt: N,
  dueAtLocal: N,
  opensAt: N,
  opensAtLocal: N,
  cutoffAt: N,
  cutoffAtLocal: N,
  overdue: z.boolean(),
  score: Num,
  maxScore: Num,
});

export function registerLmsTools(server: McpServer, deps: ServerDeps, d: LmsToolDeps): void {
  const tz = d.timezone;
  const p = d.prisma;
  const acct = { accountId: d.accountId };

  const item = (
    r: AcademicRecord & { course: { code: string | null; name: string } },
    now: Date,
  ) => {
    const status = statusOf(r, now);
    return {
      id: r.id,
      kind: r.kind.toLowerCase(),
      course: courseLabel(r.course),
      title: r.title,
      status,
      ...at('dueAt', r.dueAt, tz),
      ...at('opensAt', r.openAt, tz),
      ...at('cutoffAt', r.closeAt, tz),
      overdue: Boolean(r.dueAt && r.dueAt < now && pending(status)),
      score: r.score,
      maxScore: r.maxScore,
    };
  };

  /** Deadlines must not be answered from an old sync: refresh first (bounded wait), then read. */
  async function freshDeadlines() {
    const f = await freshness(d, DEADLINE_AREAS);
    if (!f.stale) return f;
    await Promise.race([d.sync.run('deadlines'), new Promise((r) => setTimeout(r, 25_000))]).catch(
      () => undefined,
    );
    return freshness(d, DEADLINE_AREAS);
  }

  defineTool(server, deps, {
    name: 'lms_status',
    title: 'LMS status',
    input: z.object({}),
    output: z.object({
      account: S,
      status: S,
      problem: N,
      site: z.object({ name: S, release: N }).nullable(),
      syncIntervalMinutes: z.number(),
      lastSync: z
        .object({
          at: N,
          atLocal: N,
          ok: z.boolean(),
          partial: z.boolean(),
          durationMs: z.number(),
          moodleCalls: z.number(),
          error: N,
        })
        .nullable(),
      areas: z.array(z.object({ area: S, lastSuccessAt: N, lastSuccessAtLocal: N, error: N })),
      unavailableFeatures: z.array(S),
      counts: z.record(S, z.number()),
    }),
    handler: async () => {
      const a = await p.integrationAccount.findUniqueOrThrow({ where: { id: d.accountId } });
      let site: { name: string; release: string | null } | null = null;
      let problem =
        a.status === 'NEEDS_REAUTH'
          ? `sign-in failed: ${a.authError ?? 'credentials rejected'}`
          : null;
      const unavailable: string[] = [];
      try {
        const s = await d.client.siteInfo();
        site = { name: s.sitename, release: s.release ?? null };
        for (const fn of READ_FUNCTIONS)
          if (!d.client.supports(fn)) unavailable.push(FUNCTION_FEATURES[fn].feature);
      } catch (e) {
        problem ??= e instanceof MoodleError ? e.message : 'the LMS could not be reached';
      }
      const [states, grouped, courses, current] = await Promise.all([
        p.syncState.findMany({
          where: { ...acct, kind: { startsWith: 'lms.' } },
          orderBy: { kind: 'asc' },
        }),
        p.academicRecord.groupBy({
          by: ['kind'],
          where: { ...acct, removedAt: null },
          _count: true,
        }),
        p.academicCourse.count({ where: { ...acct, removedAt: null } }),
        p.academicCourse.count({ where: { ...acct, removedAt: null, current: true } }),
      ]);
      const last = (
        a.config as {
          lastSync?: {
            startedAt: string;
            ok: boolean;
            partial: boolean;
            durationMs: number;
            moodleCalls: number;
            error?: string;
          };
        } | null
      )?.lastSync;
      return {
        account: a.label,
        status: a.status.toLowerCase(),
        problem,
        site,
        syncIntervalMinutes: d.intervalMinutes,
        lastSync: last
          ? {
              ...(at('at', new Date(last.startedAt), tz) as {
                at: string | null;
                atLocal: string | null;
              }),
              ok: last.ok,
              partial: last.partial,
              durationMs: last.durationMs,
              moodleCalls: last.moodleCalls,
              error: last.error ?? null,
            }
          : null,
        areas: states.map((s) => ({
          area: s.kind.slice(4),
          ...(at('lastSuccessAt', s.lastSuccessAt, tz) as {
            lastSuccessAt: string | null;
            lastSuccessAtLocal: string | null;
          }),
          error: s.lastError,
        })),
        unavailableFeatures: [...new Set(unavailable)],
        counts: {
          courses,
          currentCourses: current,
          ...Object.fromEntries(grouped.map((g) => [g.kind.toLowerCase() + 's', g._count])),
        },
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_courses',
    title: 'LMS courses',
    input: z.object({
      include_past: z.boolean().optional().describe('also list past/historical courses'),
      query: S.max(120).optional().describe('only courses whose code or name contains these words'),
    }),
    output: z.object({
      courses: z.array(
        z.object({
          id: S,
          code: N,
          name: S,
          current: z.boolean(),
          teachers: z.array(S),
          startAt: N,
          startAtLocal: N,
          endAt: N,
          endAtLocal: N,
          progressPercent: Num,
        }),
      ),
      freshness: Fresh,
    }),
    handler: async ({ include_past, query }) => {
      const rows = await p.academicCourse.findMany({
        where: { ...acct, removedAt: null, ...(include_past ? {} : { current: true }) },
        orderBy: [{ current: 'desc' }, { name: 'asc' }],
      });
      const words = (query ?? '')
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 1);
      return {
        courses: rows
          .filter((c) => words.every((w) => `${c.code ?? ''} ${c.name}`.toLowerCase().includes(w)))
          .slice(0, 40)
          .map((c) => ({
            id: c.id,
            code: c.code,
            name: c.name,
            current: c.current,
            teachers: c.teachers,
            ...(at('startAt', c.startAt, tz) as {
              startAt: string | null;
              startAtLocal: string | null;
            }),
            ...(at('endAt', c.endAt, tz) as { endAt: string | null; endAtLocal: string | null }),
            progressPercent: c.progress,
          })),
        freshness: await freshness(d, ['courses']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_course_overview',
    title: 'Course overview',
    input: z.object({ course }),
    output: z.object({
      course: z.object({
        id: S,
        code: N,
        name: S,
        current: z.boolean(),
        teachers: z.array(S),
        progressPercent: Num,
      }),
      assignments: z.array(Item),
      quizzes: z.array(Item),
      announcements: z.array(z.object({ id: S, title: S, postedAt: N, postedAtLocal: N })),
      sections: z.array(
        z.object({ section: S, materials: z.array(z.object({ id: S, title: S, type: S })) }),
      ),
      materialsTotal: z.number(),
      grades: z.array(z.object({ title: S, status: S, score: Num, maxScore: Num })),
      freshness: Fresh,
    }),
    handler: async ({ course: q }) => {
      const c = await resolveCourse(d, q);
      const now = new Date();
      const where = { ...acct, courseId: c.id, removedAt: null };
      const inc = { course: { select: { code: true, name: true } } } as const;
      const [work, news, mats, grades] = await Promise.all([
        p.academicRecord.findMany({
          where: { ...where, kind: { in: ['ASSIGNMENT', 'QUIZ'] } },
          include: inc,
          orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }],
          take: 60,
        }),
        p.academicRecord.findMany({
          where: { ...where, kind: 'ANNOUNCEMENT' },
          orderBy: { postedAt: 'desc' },
          take: 3,
        }),
        p.academicRecord.findMany({
          where: { ...where, kind: 'MATERIAL' },
          orderBy: [{ postedAt: 'asc' }],
          take: 400,
          select: { id: true, title: true, url: true, data: true },
        }),
        p.academicRecord.findMany({
          where: { ...where, kind: 'GRADE' },
          orderBy: { title: 'asc' },
          take: 30,
        }),
      ]);
      const sections = new Map<string, Array<{ id: string; title: string; type: string }>>();
      let shown = 0;
      for (const m of mats) {
        const md = (m.data ?? {}) as { section?: string; assignment?: string };
        if (md.assignment || shown >= 40) continue;
        const s = md.section ?? 'Other';
        if (!sections.has(s) && sections.size >= 15) continue;
        sections.set(s, [
          ...(sections.get(s) ?? []),
          { id: m.id, title: clip(m.title, 100), type: m.url ? 'link' : 'file' },
        ]);
        shown++;
      }
      return {
        course: {
          id: c.id,
          code: c.code,
          name: c.name,
          current: c.current,
          teachers: c.teachers,
          progressPercent: c.progress,
        },
        assignments: work.filter((r) => r.kind === 'ASSIGNMENT').map((r) => item(r, now)),
        quizzes: work.filter((r) => r.kind === 'QUIZ').map((r) => item(r, now)),
        announcements: news.map((n) => ({
          id: n.id,
          title: n.title,
          ...(at('postedAt', n.postedAt, tz) as {
            postedAt: string | null;
            postedAtLocal: string | null;
          }),
        })),
        sections: [...sections].map(([section, materials]) => ({ section, materials })),
        materialsTotal: mats.length,
        grades: grades.map((g) => ({
          title: g.title,
          status: g.status ?? 'unknown',
          score: g.score,
          maxScore: g.maxScore,
        })),
        freshness: await freshness(d, ['assignments', 'quizzes', 'materials', 'announcements']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_deadlines',
    title: 'Academic deadlines',
    input: z.object({
      days_ahead: z
        .number()
        .int()
        .min(1)
        .max(120)
        .optional()
        .describe('how far ahead (default 14)'),
      include_overdue: z
        .boolean()
        .optional()
        .describe('also list missed work from the last 14 days (default true)'),
      course: course.optional(),
      kind: z.enum(['all', 'assignment', 'quiz', 'event']).optional(),
      pending_only: z.boolean().optional().describe('only work not yet submitted/attempted'),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    output: z.object({
      deadlines: z.array(Item),
      overdueCount: z.number(),
      withoutDeadline: z.number(),
      truncated: z.boolean(),
      freshness: Fresh,
    }),
    handler: async ({ days_ahead, include_overdue, course: q, kind, pending_only, limit }) => {
      const fresh = await freshDeadlines();
      const now = new Date();
      const c = q ? await resolveCourse(d, q) : undefined;
      const kinds =
        !kind || kind === 'all'
          ? (['ASSIGNMENT', 'QUIZ', 'EVENT'] as const)
          : ([kind.toUpperCase()] as Array<'ASSIGNMENT' | 'QUIZ' | 'EVENT'>);
      const from = include_overdue === false ? now : new Date(now.getTime() - 14 * 86_400_000);
      const base = {
        ...acct,
        removedAt: null,
        kind: { in: [...kinds] },
        ...(c ? { courseId: c.id } : { course: { current: true, removedAt: null } }),
      };
      const [rows, undated] = await Promise.all([
        p.academicRecord.findMany({
          where: {
            ...base,
            dueAt: { gte: from, lte: new Date(now.getTime() + (days_ahead ?? 14) * 86_400_000) },
          },
          include: { course: { select: { code: true, name: true } } },
          orderBy: { dueAt: 'asc' },
          take: 300,
        }),
        p.academicRecord.count({ where: { ...base, kind: 'ASSIGNMENT', dueAt: null } }),
      ]);
      const items = rows
        .map((r) => item(r, now))
        // A past deadline is listed only when the work is still outstanding.
        .filter(
          (i) =>
            (i.dueAt! >= now.toISOString() || i.overdue) && (!pending_only || pending(i.status)),
        );
      const max = limit ?? 25;
      return {
        deadlines: items.slice(0, max),
        overdueCount: items.filter((i) => i.overdue).length,
        withoutDeadline: undated,
        truncated: items.length > max,
        freshness: fresh,
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_assignment_details',
    title: 'Assignment details',
    input: z.object({
      id: S.max(80).optional().describe('assignment id from another lms_ result'),
      title: S.max(200).optional().describe('words from the assignment title, when there is no id'),
      course: course.optional(),
    }),
    output: z.object({
      id: S,
      course: S,
      courseName: S,
      title: S,
      instructions: S,
      status: S,
      opensAt: N,
      opensAtLocal: N,
      dueAt: N,
      dueAtLocal: N,
      cutoffAt: N,
      cutoffAtLocal: N,
      extensionDueAt: N,
      extensionDueAtLocal: N,
      submittedAt: N,
      submittedAtLocal: N,
      gradingStatus: N,
      grade: z.object({ score: Num, maxScore: Num, display: N }).nullable(),
      feedback: N,
      files: z.array(z.object({ id: S, filename: S, kind: S, sizeBytes: Num })),
      checkedLive: z.boolean(),
      freshness: Fresh,
    }),
    handler: async ({ id, title, course: q }) => {
      if (!id && !title)
        throw new ToolInputError('give the assignment id, or words from its title');
      const c = q ? await resolveCourse(d, q) : undefined;
      let r;
      if (id) {
        r = await p.academicRecord.findFirst({
          where: { ...acct, kind: 'ASSIGNMENT', ...(isUuid(id) ? { id } : { externalId: id }) },
          include: { course: { select: { code: true, name: true } } },
        });
        if (!r) throw new ToolInputError('no assignment with that id');
      } else {
        const words = title!
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((w) => w.length > 0);
        const all = await p.academicRecord.findMany({
          where: { ...acct, kind: 'ASSIGNMENT', removedAt: null, ...(c ? { courseId: c.id } : {}) },
          include: { course: { select: { code: true, name: true, current: true } } },
        });
        const m = all.filter((a) => words.every((w) => a.title.toLowerCase().includes(w)));
        const cur = m.filter((a) => a.course.current);
        const hits = cur.length ? cur : m;
        if (!hits.length)
          throw new ToolInputError(
            `no assignment titled like "${clip(title!, 60)}"; lms_deadlines or lms_course_overview list them`,
          );
        if (hits.length > 1)
          throw new ToolInputError(
            `several assignments match: ${hits
              .slice(0, 8)
              .map((a) => `"${clip(a.title, 50)}" (${courseLabel(a.course)}, id ${a.id})`)
              .join('; ')}`,
          );
        r = hits[0]!;
      }
      // The owner's submission status is read live: it is the one thing that changes minute to minute.
      let checkedLive = false;
      const n = Number(r.externalId.split(':')[1]);
      if (Number.isFinite(n) && d.client.supports('mod_assign_get_submission_status')) {
        try {
          const st = await d.client.call(
            'mod_assign_get_submission_status',
            { assignid: n },
            SubmissionStatus,
          );
          const s = submissionOf(st, { nosubmissions: false });
          const data = {
            ...((r.data ?? {}) as Record<string, unknown>),
            submittedAt: s.submittedAt?.toISOString() ?? null,
            extensionDueAt: s.extensionDueAt?.toISOString() ?? null,
            gradingStatus: s.gradingStatus,
            gradeDisplay: s.gradeDisplay,
            feedback: s.feedback,
            statusCheckedAt: new Date().toISOString(),
          };
          r = await p.academicRecord.update({
            where: { id: r.id },
            data: {
              status: s.status,
              score: s.score ?? r.score,
              ...(s.extensionDueAt && (!r.dueAt || s.extensionDueAt > r.dueAt)
                ? { dueAt: s.extensionDueAt }
                : {}),
              data: data as Prisma.InputJsonValue,
            },
            include: { course: { select: { code: true, name: true } } },
          });
          checkedLive = true;
        } catch (e) {
          if (!(e instanceof MoodleError)) throw e; // fall back to the synced status
        }
      }
      const data = (r.data ?? {}) as {
        submittedAt?: string | null;
        extensionDueAt?: string | null;
        gradingStatus?: string | null;
        gradeDisplay?: string | null;
        feedback?: string | null;
      };
      const files = await p.academicRecord.findMany({
        where: {
          ...acct,
          kind: 'MATERIAL',
          removedAt: null,
          data: { path: ['assignment'], equals: r.externalId },
        },
        select: { id: true, title: true, sourceRef: true, data: true },
        take: 20,
      });
      const now = new Date();
      return {
        id: r.id,
        course: courseLabel(r.course),
        courseName: r.course.name,
        title: r.title,
        instructions: clip(r.body ?? '', 6000),
        status: assignmentStatus(r, now),
        ...(at('opensAt', r.openAt, tz) as { opensAt: string | null; opensAtLocal: string | null }),
        ...(at('dueAt', r.dueAt, tz) as { dueAt: string | null; dueAtLocal: string | null }),
        ...(at('cutoffAt', r.closeAt, tz) as {
          cutoffAt: string | null;
          cutoffAtLocal: string | null;
        }),
        ...(at(
          'extensionDueAt',
          data.extensionDueAt ? new Date(data.extensionDueAt) : null,
          tz,
        ) as { extensionDueAt: string | null; extensionDueAtLocal: string | null }),
        ...(at('submittedAt', data.submittedAt ? new Date(data.submittedAt) : null, tz) as {
          submittedAt: string | null;
          submittedAtLocal: string | null;
        }),
        gradingStatus: data.gradingStatus ?? null,
        grade:
          r.score !== null || data.gradeDisplay
            ? { score: r.score, maxScore: r.maxScore, display: data.gradeDisplay ?? null }
            : null,
        feedback: data.feedback ? clip(data.feedback, 1500) : null,
        files: files.map((f) => ({
          id: f.id,
          filename: (f.data as { filename?: string } | null)?.filename ?? f.title,
          kind: f.sourceRef === 'mod_assign_get_submission_status' ? 'feedback' : 'instructions',
          sizeBytes: (f.data as { size?: number } | null)?.size ?? null,
        })),
        checkedLive,
        freshness: await freshness(d, ['assignments']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_search_materials',
    title: 'Search course materials',
    input: z.object({
      query: S.min(1).max(200),
      course: course.optional(),
      limit: z.number().int().min(1).max(30).optional(),
    }),
    output: z.object({
      results: z.array(
        z.object({
          id: S,
          title: S,
          course: S,
          section: N,
          type: S,
          filename: N,
          mimeType: N,
          sizeBytes: Num,
          url: N,
          postedAt: N,
          postedAtLocal: N,
          matchedContent: z.boolean(),
        }),
      ),
      total: z.number(),
      freshness: Fresh,
    }),
    handler: async ({ query, course: q, limit }) => {
      const c = q ? await resolveCourse(d, q) : undefined;
      const terms = [
        ...new Set(
          query
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((t) => t.length > 1),
        ),
      ].slice(0, 8);
      if (!terms.length) throw new ToolInputError('give at least one word to search for');
      const rows = await p.academicRecord.findMany({
        where: {
          ...acct,
          kind: 'MATERIAL',
          removedAt: null,
          ...(c ? { courseId: c.id } : { course: { current: true, removedAt: null } }),
        },
        include: { course: { select: { code: true, name: true } } },
        take: 5000,
      });
      const cached = new Map(
        rows
          .map(
            (r) =>
              [
                ((r.data ?? {}) as { cache?: { attachmentId?: string } }).cache?.attachmentId,
                r.id,
              ] as const,
          )
          .filter((x): x is readonly [string, string] => Boolean(x[0])),
      );
      const inText = new Set<string>();
      if (cached.size)
        for (const t of terms) {
          const hits = await p.attachment.findMany({
            where: { id: { in: [...cached.keys()] }, text: { contains: t, mode: 'insensitive' } },
            select: { id: true },
          });
          hits.forEach((h) => inText.add(cached.get(h.id)!));
        }
      const scored = rows
        .map((r) => {
          const hay =
            `${r.title} ${r.body ?? ''} ${(r.data as { filename?: string } | null)?.filename ?? ''}`.toLowerCase();
          const score =
            terms.filter((t) => hay.includes(t)).length * 2 + (inText.has(r.id) ? 1 : 0);
          return { r, score };
        })
        .filter((x) => x.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score || (b.r.postedAt?.getTime() ?? 0) - (a.r.postedAt?.getTime() ?? 0),
        );
      return {
        results: scored.slice(0, limit ?? 10).map(({ r }) => {
          const md = (r.data ?? {}) as {
            section?: string;
            filename?: string;
            mimeType?: string;
            size?: number;
          };
          return {
            id: r.id,
            title: r.title,
            course: courseLabel(r.course),
            section: md.section ?? null,
            type: r.url ? 'link' : 'file',
            filename: md.filename ?? null,
            mimeType: md.mimeType ?? null,
            sizeBytes: md.size ?? null,
            url: r.url,
            ...(at('postedAt', r.postedAt, tz) as {
              postedAt: string | null;
              postedAtLocal: string | null;
            }),
            matchedContent: inText.has(r.id),
          };
        }),
        total: scored.length,
        freshness: await freshness(d, ['materials']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_read_document',
    title: 'Read a course document',
    input: z.object({
      id: S.min(1)
        .max(600)
        .describe(
          'file id from lms_search_materials, lms_course_overview or lms_assignment_details',
        ),
      query: S.max(300)
        .optional()
        .describe('what you are looking for: returns only the matching passages'),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(500).max(8000).optional(),
    }),
    output: z.object({
      id: S,
      artifactId: S.describe('the stored file, e.g. to attach to an email'),
      filename: S,
      course: S,
      section: N,
      readable: z.boolean(),
      reason: N,
      format: N,
      totalChars: z.number(),
      passages: z.array(z.object({ ref: N, text: S })).nullable(),
      text: N,
      offset: z.number(),
      hasMore: z.boolean(),
    }),
    handler: async ({ id, query, offset, limit }) => {
      const r = await documentRecord(d, id);
      const doc = await ensureDocument(d, r);
      const md = (r.data ?? {}) as { section?: string };
      const head = {
        id: r.id,
        artifactId: doc.attachmentId,
        filename: doc.filename,
        course: courseLabel(r.course),
        section: md.section ?? null,
      };
      if (doc.text === null)
        return {
          ...head,
          readable: false,
          reason: `${doc.mimeType} files cannot be read as text (only PDF, DOCX, PPTX and plain text); it can still be sent with lms_send_document`,
          format: null,
          totalChars: 0,
          passages: null,
          text: null,
          offset: 0,
          hasMore: false,
        };
      const format = doc.source;
      if (query) {
        const ps = passages(doc.text, query);
        return {
          ...head,
          readable: true,
          reason: ps.length ? null : 'no passage matches the query; read it by offset instead',
          format,
          totalChars: doc.text.length,
          passages: ps,
          text: null,
          offset: 0,
          hasMore: false,
        };
      }
      const o = offset ?? 0;
      const l = limit ?? 5000;
      return {
        ...head,
        readable: true,
        reason: null,
        format,
        totalChars: doc.text.length,
        passages: null,
        text: doc.text.slice(o, o + l),
        offset: o,
        hasMore: o + l < doc.text.length,
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_send_document',
    title: 'Send course documents on WhatsApp',
    input: z.object({
      ids: z
        .array(S.min(1).max(600))
        .min(1)
        .max(10)
        .describe(
          'file ids from lms_search_materials, lms_course_overview or lms_assignment_details',
        ),
      caption: S.max(500).optional().describe('shown under the first file'),
    }),
    output: z.object({
      files: z.array(
        z.object({
          id: S,
          artifactId: N,
          filename: N,
          course: N,
          sizeBytes: Num,
          status: z.enum(['sent', 'delivered', 'read', 'queued', 'failed']),
          error: N,
        }),
      ),
      ok: z.boolean().describe('false if any file failed'),
      note: S,
    }),
    handler: async ({ ids, caption }, ctx) => {
      const ready: Array<{ id: string; course: string; doc: StoredDoc }> = [];
      const failed: Array<{ id: string; error: string }> = [];
      // One by one: each download is size-checked and stored before the next starts.
      for (const id of [...new Set(ids)]) {
        try {
          const r = await documentRecord(d, id);
          ready.push({ id, course: courseLabel(r.course), doc: await ensureDocument(d, r) });
        } catch (e) {
          if (!(e instanceof ToolInputError)) throw e;
          failed.push({ id, error: e.message });
        }
      }
      if (!ready.length) throw new ToolInputError(failed.map((f) => f.error).join('; '));
      const sent = await sendFilesToOwner(
        p,
        ready.map((f, i) => ({
          attachmentId: f.doc.attachmentId,
          key: `lmsdoc:${f.doc.attachmentId}`,
          caption: i === 0 ? caption : undefined,
        })),
        { correlationId: ctx.correlationId, outboundChanged: d.outboundChanged },
      );
      const files = [
        ...ready.map((f) => ({
          id: f.id,
          artifactId: f.doc.attachmentId,
          filename: f.doc.filename,
          course: f.course,
          sizeBytes: f.doc.sizeBytes,
          ...sent.get(`lmsdoc:${f.doc.attachmentId}`)!,
        })),
        ...failed.map((f) => ({
          id: f.id,
          artifactId: null,
          filename: null,
          course: null,
          sizeBytes: null,
          status: 'failed' as const,
          error: f.error,
        })),
      ];
      return { files, ok: files.every((f) => f.status !== 'failed'), note: DELIVERY_NOTE };
    },
  });

  defineTool(server, deps, {
    name: 'lms_announcements',
    title: 'Course announcements',
    input: z.object({
      course: course.optional(),
      days: z.number().int().min(1).max(180).optional().describe('how far back (default 30)'),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    output: z.object({
      announcements: z.array(
        z.object({ id: S, course: S, title: S, author: N, postedAt: N, postedAtLocal: N, text: S }),
      ),
      freshness: Fresh,
    }),
    handler: async ({ course: q, days, limit }) => {
      const c = q ? await resolveCourse(d, q) : undefined;
      const rows = await p.academicRecord.findMany({
        where: {
          ...acct,
          kind: 'ANNOUNCEMENT',
          removedAt: null,
          postedAt: { gte: new Date(Date.now() - (days ?? 30) * 86_400_000) },
          ...(c ? { courseId: c.id } : { course: { current: true, removedAt: null } }),
        },
        include: { course: { select: { code: true, name: true } } },
        orderBy: { postedAt: 'desc' },
        take: limit ?? 8,
      });
      return {
        announcements: rows.map((r) => ({
          id: r.id,
          course: courseLabel(r.course),
          title: r.title,
          author: (r.data as { author?: string | null } | null)?.author ?? null,
          ...(at('postedAt', r.postedAt, tz) as {
            postedAt: string | null;
            postedAtLocal: string | null;
          }),
          text: clip(r.body ?? '', 800),
        })),
        freshness: await freshness(d, ['announcements']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_grades',
    title: 'Grades',
    input: z.object({ course: course.optional() }),
    output: z.object({
      courses: z.array(
        z.object({
          course: S,
          courseName: S,
          items: z.array(
            z.object({
              title: S,
              status: z.enum(['graded', 'not_graded', 'hidden']),
              score: Num,
              maxScore: Num,
              display: N,
              percentage: N,
              feedback: N,
              gradedAt: N,
              gradedAtLocal: N,
            }),
          ),
        }),
      ),
      note: S,
      freshness: Fresh,
    }),
    handler: async ({ course: q }) => {
      const c = q ? await resolveCourse(d, q) : undefined;
      const rows = await p.academicRecord.findMany({
        where: {
          ...acct,
          kind: 'GRADE',
          removedAt: null,
          ...(c ? { courseId: c.id } : { course: { current: true, removedAt: null } }),
        },
        include: { course: { select: { code: true, name: true } } },
        orderBy: [{ courseId: 'asc' }, { title: 'asc' }],
        take: 300,
      });
      type G = {
        title: string;
        status: 'graded' | 'not_graded' | 'hidden';
        score: number | null;
        maxScore: number | null;
        display: string | null;
        percentage: string | null;
        feedback: string | null;
        gradedAt: string | null;
        gradedAtLocal: string | null;
      };
      const by = new Map<string, { course: string; courseName: string; items: G[] }>();
      for (const r of rows) {
        const k = r.courseId;
        const g = by.get(k) ?? {
          course: courseLabel(r.course),
          courseName: r.course.name,
          items: [],
        };
        const md = (r.data ?? {}) as {
          display?: string | null;
          percentage?: string | null;
          feedback?: string | null;
        };
        if (g.items.length < 40)
          g.items.push({
            title: r.title,
            status: (r.status ?? 'not_graded') as 'graded' | 'not_graded' | 'hidden',
            score: r.score,
            maxScore: r.maxScore,
            display: md.display ?? null,
            percentage: md.percentage ?? null,
            feedback: md.feedback ? clip(md.feedback, 400) : null,
            ...(at('gradedAt', r.postedAt, tz) as {
              gradedAt: string | null;
              gradedAtLocal: string | null;
            }),
          });
        by.set(k, g);
      }
      return {
        courses: [...by.values()],
        note: 'hidden = not released to the student yet; not_graded = no mark yet. Neither is a zero.',
        freshness: await freshness(d, ['grades']),
      };
    },
  });

  defineTool(server, deps, {
    name: 'lms_refresh',
    title: 'Refresh LMS data',
    input: z.object({
      scope: z
        .enum(['all', 'deadlines', 'course'])
        .optional()
        .describe('default all; deadlines is fastest'),
      course: course.optional().describe('with scope course'),
    }),
    output: z.object({
      ok: z.boolean(),
      partial: z.boolean(),
      error: N,
      durationMs: z.number(),
      changes: z.number(),
      areas: z.array(z.object({ area: S, ok: z.boolean(), items: z.number(), error: N })),
    }),
    handler: async ({ scope, course: q }) => {
      const s =
        scope === 'course' ? { courseId: (await resolveCourse(d, q ?? '')).id } : (scope ?? 'all');
      const r = await d.sync.run(s);
      return {
        ok: r.ok,
        partial: r.partial,
        error: r.error ?? null,
        durationMs: r.durationMs,
        changes: r.changes,
        areas: Object.entries(r.resources).map(([area, x]) => ({
          area,
          ok: x!.ok,
          items: x!.items,
          error: x!.error ?? null,
        })),
      };
    },
  });

  const Prefs = z.object({
    newAssignments: z.boolean(),
    deadlineChanges: z.boolean(),
    overdue: z.boolean(),
    newQuizzes: z.boolean(),
    announcements: z.boolean(),
    materials: z.boolean(),
    grades: z.boolean(),
    reminderHours: z.array(z.number()),
    briefing: z.object({ cadence: S, time: S, weekday: z.number().nullable() }).nullable(),
  });
  const view = (x: AcademicPrefs) => ({
    newAssignments: x.newAssignments,
    deadlineChanges: x.deadlineChanges,
    overdue: x.overdue,
    newQuizzes: x.newQuizzes,
    announcements: x.announcements,
    materials: x.materials,
    grades: x.grades,
    reminderHours: x.reminderHours,
    briefing: x.briefing
      ? { cadence: x.briefing.cadence, time: x.briefing.time, weekday: x.briefing.weekday ?? null }
      : null,
  });
  defineTool(server, deps, {
    name: 'lms_notification_preferences',
    title: 'Academic notification preferences',
    input: z.object({
      action: z.enum(['get', 'set']),
      all_updates: z.boolean().optional().describe('turn every update type on or off at once'),
      new_assignments: z.boolean().optional(),
      deadline_changes: z.boolean().optional(),
      overdue: z.boolean().optional(),
      new_quizzes: z.boolean().optional(),
      announcements: z.boolean().optional(),
      materials: z.boolean().optional(),
      grades: z.boolean().optional(),
      reminder_hours: z
        .array(z.number().positive().max(336))
        .max(5)
        .optional()
        .describe('hours before each deadline, e.g. [24, 2]; [] turns reminders off'),
      briefing: z.enum(['off', 'daily', 'weekly']).optional(),
      briefing_time: S.regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .optional()
        .describe('HH:MM local, default 08:00'),
      briefing_weekday: z
        .number()
        .int()
        .min(0)
        .max(6)
        .optional()
        .describe('0 = Sunday; weekly only, default Monday'),
    }),
    output: z.object({
      preferences: Prefs,
      anythingOn: z.boolean(),
      quietHours: z.object({ start: S, end: S }).nullable(),
    }),
    handler: async (a) => {
      let prefs = await readAcademicPrefs(p);
      if (a.action === 'set') {
        const all = a.all_updates;
        const pick = (v: boolean | undefined, cur: boolean) => v ?? all ?? cur;
        const patch: Partial<AcademicPrefs> = {
          newAssignments: pick(a.new_assignments, prefs.newAssignments),
          deadlineChanges: pick(a.deadline_changes, prefs.deadlineChanges),
          overdue: pick(a.overdue, prefs.overdue),
          newQuizzes: pick(a.new_quizzes, prefs.newQuizzes),
          announcements: pick(a.announcements, prefs.announcements),
          materials: pick(a.materials, prefs.materials),
          grades: pick(a.grades, prefs.grades),
          ...(a.reminder_hours ? { reminderHours: a.reminder_hours } : {}),
        };
        if (a.briefing === 'off') patch.briefing = null;
        else if (
          a.briefing ||
          (prefs.briefing && (a.briefing_time || a.briefing_weekday !== undefined))
        ) {
          const cadence = a.briefing ?? prefs.briefing!.cadence;
          patch.briefing = {
            cadence,
            time: a.briefing_time ?? prefs.briefing?.time ?? '08:00',
            ...(cadence === 'weekly'
              ? { weekday: a.briefing_weekday ?? prefs.briefing?.weekday ?? 1 }
              : {}),
          };
        }
        prefs = await writeAcademicPrefs(p, patch);
      }
      const v = view(prefs);
      const quiet = (await p.setting.findUnique({ where: { key: 'notifications' } }))?.value as
        { quietHours?: { start: string; end: string } } | undefined;
      return {
        preferences: v,
        anythingOn:
          Object.values(v).some((x) => x === true) ||
          v.reminderHours.length > 0 ||
          v.briefing !== null,
        quietHours: quiet?.quietHours ?? null,
      };
    },
  });
}
