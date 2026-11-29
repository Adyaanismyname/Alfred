import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { ArtifactError, ArtifactStore } from '@alfred/integrations';
import { pdf } from '../helpers/fake-moodle.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';

const KB = 1024;
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

dbDescribe('ArtifactStore (real Postgres)', () => {
  let prisma: PrismaClient;
  let now = Date.parse('2026-12-01T10:00:00Z');
  beforeAll(() => {
    prisma = testPrisma();
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDb(prisma);
    now = Date.parse('2026-12-01T10:00:00Z');
  });
  const store = (o: ConstructorParameters<typeof ArtifactStore>[1] = {}) =>
    new ArtifactStore(prisma, { now: () => new Date(now), ...o });
  const put = (s: ArtifactStore, name: string, data: Uint8Array, source = 'lms' as const) =>
    s.put({ direction: 'IN', source, sourceRef: name, filename: name, mimeType: '', data });

  it('stores the same download once, survives a restart, and keeps bytes out of metadata reads', async () => {
    const file = pdf(['Lecture 12: Spark Streaming']);
    const a = await store().put({
      direction: 'IN',
      source: 'lms',
      sourceRef: 'rec-1',
      filename: 'Lecture 12',
      mimeType: 'application/octet-stream',
      data: file,
      extract: true,
    });
    expect(a).toMatchObject({
      filename: 'Lecture 12.pdf',
      mimeType: 'application/pdf',
      reused: false,
    });
    expect(a.text).toMatch(/\[page 1\]\nLecture 12: Spark Streaming/);
    const b = await store().put({
      direction: 'IN',
      source: 'lms',
      filename: 'Lecture 12',
      mimeType: 'application/pdf',
      data: file,
    });
    expect(b).toMatchObject({ id: a.id, reused: true });
    expect(await prisma.attachment.count()).toBe(1);
    expect(
      (await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).expiresAt!.getTime(),
    ).toBe(now + 30 * 86_400_000);
    // a new process (a redeploy) finds it by where it came from; the bytes are intact
    const again = await new ArtifactStore(prisma).findSource('lms', 'rec-1');
    expect(again?.id).toBe(a.id);
    const row = await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(Buffer.from(row.data).equals(file)).toBe(true);
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('enforces the size limit and refuses empty files and programs', async () => {
    const s = store({ maxBytes: 10 * KB });
    await expect(put(s, 'big.bin', bytes(11 * KB))).rejects.toThrow(/over the 0 MB limit/);
    expect(() => s.assertSize(11 * KB)).toThrow(ArtifactError);
    await expect(put(s, 'empty.txt', new Uint8Array())).rejects.toThrow(/empty/);
    await expect(put(s, 'x.exe', bytes(10))).rejects.toThrow(/executable/);
    expect(await prisma.attachment.count()).toBe(0);
  });

  it('stays under the quota by evicting the least recently used downloads, never uploads or files being sent', async () => {
    const s = store({ quotaBytes: 30 * KB });
    const upload = await put(s, 'mine.bin', bytes(10 * KB, 1), 'whatsapp' as never);
    const old = await put(s, 'old.bin', bytes(10 * KB, 2));
    now += 1000;
    const sending = await put(s, 'sending.bin', bytes(5 * KB, 3));
    await prisma.channelOutbound.create({
      data: { dedupeKey: 'k', kind: 'report', attachmentId: sending.id, status: 'PENDING' },
    });
    now += 1000;
    await s.findSource('lms', 'old.bin'); // used again: now the most recent
    now += 1000;
    const fresh = await put(s, 'new.bin', bytes(10 * KB, 4));
    const left = (await prisma.attachment.findMany({ select: { id: true } })).map((r) => r.id);
    expect(left.sort()).toEqual([upload.id, sending.id, fresh.id].sort());
    expect(left).not.toContain(old.id);
    // nothing left to evict: a download that does not fit is refused, an upload is still kept
    await expect(put(s, 'huge.bin', bytes(20 * KB, 5))).rejects.toThrow(/storage is full/);
    await expect(put(s, 'mine2.bin', bytes(20 * KB, 6), 'whatsapp' as never)).resolves.toBeTruthy();
  });

  it('deletes downloads after the retention period, but not uploads, reports or files waiting to be sent', async () => {
    const s = store({ retentionDays: 1 });
    const dl = await put(s, 'a.bin', bytes(100, 1));
    const busy = await put(s, 'b.bin', bytes(100, 2));
    const upload = await put(s, 'c.bin', bytes(100, 3), 'whatsapp' as never);
    await prisma.channelOutbound.create({
      data: { dedupeKey: 'k2', kind: 'report', attachmentId: busy.id, status: 'SENDING' },
    });
    now += 2 * 86_400_000;
    expect(await s.cleanup()).toBe(1);
    const left = (await prisma.attachment.findMany({ select: { id: true } })).map((r) => r.id);
    expect(left.sort()).toEqual([busy.id, upload.id].sort());
    expect(left).not.toContain(dl.id);
  });
});
