import { createHash } from 'node:crypto';
import type { AcademicCourse, AcademicRecord, PrismaClient } from '@alfred/database';
import { extractDocument } from '@alfred/integrations';
import {
  fileVersion,
  MoodleError,
  type MoodleClient,
  type MoodleSync,
  type Resource,
} from '@alfred/integrations/moodle';
import { formatLocal } from '@alfred/toolkit';
import { ToolInputError } from '../define-tool.js';

export interface LmsToolDeps {
  prisma: PrismaClient;
  accountId: string;
  client: MoodleClient;
  sync: MoodleSync;
  timezone: string;
  intervalMinutes: number;
  /** Per-file download limit (default 20 MB). */
  maxFileBytes?: number;
  /** Total size of LMS files kept in Alfred's storage before the oldest are evicted (default 300 MB). */
  cacheBytes?: number;
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** `{ name: iso, nameLocal: text }`: the tool contract for every instant. */
export function at<N extends string>(name: N, d: Date | null | undefined, tz: string) {
  return {
    [name]: d ? d.toISOString() : null,
    [`${name}Local`]: d ? formatLocal(d, tz) : null,
  } as Record<N | `${N}Local`, string | null>;
}

export type Freshness = {
  syncedAt: string | null;
  syncedAtLocal: string | null;
  stale: boolean;
  problem: string | null;
};

/** How old the synced data behind a result is. The agent marks claims from stale data as possibly out of date. */
export async function freshness(d: LmsToolDeps, areas: Resource[]): Promise<Freshness> {
  const [states, account] = await Promise.all([
    d.prisma.syncState.findMany({
      where: { accountId: d.accountId, kind: { in: areas.map((a) => `lms.${a}`) } },
    }),
    d.prisma.integrationAccount.findUnique({
      where: { id: d.accountId },
      select: { status: true, authError: true },
    }),
  ]);
  const times = areas.map((a) => states.find((s) => s.kind === `lms.${a}`)?.lastSuccessAt ?? null);
  const oldest = times.includes(null)
    ? null
    : new Date(Math.min(...times.map((t) => t!.getTime())));
  const window = (2 * d.intervalMinutes + 10) * 60_000;
  const errors = states.map((s) => s.lastError).filter(Boolean);
  return {
    ...(at('syncedAt', oldest, d.timezone) as {
      syncedAt: string | null;
      syncedAtLocal: string | null;
    }),
    stale: !oldest || Date.now() - oldest.getTime() > window,
    problem:
      account?.status === 'NEEDS_REAUTH'
        ? `LMS sign-in failed: ${account.authError ?? 'credentials rejected'}`
        : errors.length
          ? clip(String(errors[0]), 200)
          : null,
  };
}

export type CourseRow = Pick<
  AcademicCourse,
  | 'id'
  | 'externalId'
  | 'code'
  | 'name'
  | 'current'
  | 'teachers'
  | 'startAt'
  | 'endAt'
  | 'progress'
  | 'removedAt'
>;

/** Resolve "CS101", "data structures" or an id to exactly one course, or explain the options. */
export async function resolveCourse(d: LmsToolDeps, q: string): Promise<CourseRow> {
  const all = await d.prisma.academicCourse.findMany({
    where: { accountId: d.accountId },
    orderBy: [{ current: 'desc' }, { name: 'asc' }],
  });
  const s = q.trim().toLowerCase();
  const exact = all.filter(
    (c) =>
      c.id === q || c.externalId === q || c.code?.toLowerCase() === s || c.name.toLowerCase() === s,
  );
  const words = s.split(/\W+/).filter((w) => w.length > 1);
  const fuzzy = all.filter((c) => {
    const hay = `${c.code ?? ''} ${c.name}`.toLowerCase();
    return words.length > 0 && words.every((w) => hay.includes(w));
  });
  const pick = (xs: typeof all) =>
    xs.filter((c) => c.current).length === 1 ? xs.filter((c) => c.current) : xs;
  const m = exact.length ? pick(exact) : pick(fuzzy);
  if (m.length === 1) return m[0]!;
  const list = (xs: typeof all) =>
    xs
      .filter((c) => !c.removedAt)
      .slice(0, 12)
      .map((c) => c.code || c.name)
      .join(', ');
  if (!m.length)
    throw new ToolInputError(
      all.length
        ? `no course matches "${clip(q, 60)}"; the courses are: ${list(all.filter((c) => c.current).length ? all.filter((c) => c.current) : all)}`
        : 'no courses are synced yet; run lms_refresh or check lms_status',
    );
  throw new ToolInputError(`"${clip(q, 60)}" matches several courses: ${list(m)}; say which one`);
}

export const courseLabel = (c: { code: string | null; name: string }) => c.code || c.name;

// ---------------------------------------------------------------- documents

const safeName = (n: string) =>
  n
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\p{Cc}+/gu, '')
    .replace(/^[.\s]+/, '')
    .slice(-120) || 'file';

type FileData = {
  filename?: string;
  mimeType?: string | null;
  size?: number | null;
  timemodified?: number | null;
  fileRef?: string;
  cache?: { attachmentId: string; version: string };
};

export interface StoredDoc {
  attachmentId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  text: string | null;
  source: string | null;
}

/** A downloadable course file the owner can see: never a link, never a model-supplied URL. */
export async function documentRecord(d: LmsToolDeps, id: string) {
  const r = await d.prisma.academicRecord.findFirst({
    where: {
      accountId: d.accountId,
      kind: 'MATERIAL',
      ...(isUuid(id) ? { id } : { externalId: id }),
    },
    include: { course: { select: { code: true, name: true } } },
  });
  if (!r)
    throw new ToolInputError(
      'no course file with that id; find it with lms_search_materials or lms_assignment_details',
    );
  const data = (r.data ?? {}) as FileData;
  if (!data.fileRef)
    throw new ToolInputError(
      `"${clip(r.title, 60)}" is a link, not a file${r.url ? `: ${r.url}` : ''}`,
    );
  if (r.removedAt)
    throw new ToolInputError(`"${clip(r.title, 60)}" is no longer listed on the LMS`);
  return r;
}

export const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/**
 * The file in Alfred's storage, downloaded once per Moodle version (re-downloaded only when Moodle reports a change).
 * Size-limited; the oldest cached LMS files are evicted beyond the storage quota.
 */
export async function ensureDocument(d: LmsToolDeps, r: AcademicRecord): Promise<StoredDoc> {
  const data = (r.data ?? {}) as FileData;
  const version = fileVersion(data as Record<string, unknown>);
  if (data.cache?.version === version) {
    const a = await d.prisma.attachment.findUnique({
      where: { id: data.cache.attachmentId },
      select: {
        id: true,
        filename: true,
        mimeType: true,
        sizeBytes: true,
        text: true,
        textSource: true,
      },
    });
    if (a)
      return {
        attachmentId: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        text: a.text,
        source: a.textSource,
      };
  }
  const max = d.maxFileBytes ?? 20 * 1024 * 1024;
  if (data.size && data.size > max)
    throw new ToolInputError(
      `the file is ${(data.size / 1048576).toFixed(1)} MB, over the ${Math.round(max / 1048576)} MB limit`,
    );
  let file;
  try {
    file = await d.client.download(data.fileRef!, max);
  } catch (e) {
    if (e instanceof MoodleError)
      throw new ToolInputError(`could not download it from the LMS: ${e.message}`);
    throw e;
  }
  const filename = safeName(data.filename || r.title);
  const mimeType = (data.mimeType || file.mimeType || 'application/octet-stream').slice(0, 120);
  // Reading is deterministic and local; nothing in the file is ever executed.
  const ex = await extractDocument(mimeType, filename, file.data).catch(() => null);
  await evict(d, file.data.length);
  const att = await d.prisma.attachment.create({
    data: {
      direction: 'IN',
      filename,
      mimeType,
      sizeBytes: file.data.length,
      sha256: createHash('sha256').update(file.data).digest('hex'),
      data: new Uint8Array(file.data),
      text: ex?.text ?? null,
      textSource: `lms:${ex?.source ?? 'none'}`,
    },
    select: { id: true },
  });
  await d.prisma.academicRecord.update({
    where: { id: r.id },
    data: { data: { ...data, cache: { attachmentId: att.id, version } } },
  });
  return {
    attachmentId: att.id,
    filename,
    mimeType,
    sizeBytes: file.data.length,
    text: ex?.text ?? null,
    source: ex?.source ?? null,
  };
}

/** Keep cached LMS files under the quota; never delete a file that is still waiting to be sent. */
async function evict(d: LmsToolDeps, incoming: number) {
  const quota = d.cacheBytes ?? 300 * 1024 * 1024;
  const rows = await d.prisma.attachment.findMany({
    where: { textSource: { startsWith: 'lms:' } },
    select: { id: true, sizeBytes: true },
    orderBy: { createdAt: 'desc' },
  });
  let total = incoming;
  const drop: string[] = [];
  for (const a of rows) {
    total += a.sizeBytes;
    if (total > quota) drop.push(a.id);
  }
  if (!drop.length) return;
  const busy = new Set(
    (
      await d.prisma.channelOutbound.findMany({
        where: { attachmentId: { in: drop }, status: { in: ['PENDING', 'SENDING'] } },
        select: { attachmentId: true },
      })
    ).map((o) => o.attachmentId),
  );
  await d.prisma.attachment.deleteMany({
    where: { id: { in: drop.filter((id) => !busy.has(id)) } },
  });
}

/** The passages of a document that best match a question, with their page/slide reference. */
export function passages(text: string, query: string, max = 4, size = 1500) {
  const parts: Array<{ ref: string | null; text: string }> = [];
  const marked = text.split(/\n?(?=\[(?:page|slide) \d+\]\n)/);
  for (const m of marked) {
    const ref = /^\[((?:page|slide) \d+)\]\n/.exec(m)?.[1] ?? null;
    const body = ref ? m.replace(/^\[(?:page|slide) \d+\]\n/, '') : m;
    for (let i = 0; i < body.length; i += size) parts.push({ ref, text: body.slice(i, i + size) });
  }
  const terms = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 1),
    ),
  ];
  const scored = parts
    .map((p, i) => {
      const low = p.text.toLowerCase();
      const score = terms.reduce(
        (s, t) => s + (low.split(t).length - 1) * (t.length > 3 ? 2 : 1),
        0,
      );
      return { ...p, i, score };
    })
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, max)
    .sort((a, b) => a.i - b.i);
  return scored.map((p) => ({ ref: p.ref, text: p.text.trim() }));
}
