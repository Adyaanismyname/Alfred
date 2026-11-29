import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@alfred/database';

export type FileStatus = 'sent' | 'delivered' | 'read' | 'queued' | 'failed';

/** One outbound row's outcome: acceptance (SENT) and the later receipt are kept apart. */
export function fileStatus(
  r: { status: string; delivery: string | null } | null | undefined,
): FileStatus {
  if (r?.status === 'FAILED' || r?.delivery === 'failed') return 'failed';
  if (r?.status !== 'SENT') return 'queued';
  return r.delivery === 'delivered' || r.delivery === 'read' ? r.delivery : 'sent';
}

/** What a send result tells the model about each status. Short: it is in every send result. */
export const DELIVERY_NOTE =
  'sent = WhatsApp accepted it; delivered/read = the phone confirmed it; queued = not sent yet (say it is on its way, never that it arrived); failed = not sent.';

/**
 * Queue stored files for the owner's own chat (never anyone else: recipient is always null) and wait until the
 * WhatsApp gateway reports an outcome or `waitMs` passes. Idempotent per run: the same file in the same run is queued
 * once. The status comes from the outbound rows, written by the gateway, never from this process's hopes.
 */
export async function sendFilesToOwner(
  prisma: PrismaClient,
  files: Array<{ attachmentId: string; key: string; caption?: string }>,
  o: {
    correlationId?: string;
    outboundChanged?: (ms: number) => Promise<void>;
    waitMs?: number;
  },
): Promise<Map<string, { status: FileStatus; error: string | null }>> {
  const run = o.correlationId ?? randomUUID();
  const base = Date.now();
  const keys = files.map((f) => `${f.key}:${run}`);
  await prisma.channelOutbound.createMany({
    data: files.map((f, i) => ({
      dedupeKey: keys[i]!,
      kind: 'report',
      refType: 'attachment',
      refId: f.attachmentId,
      attachmentId: f.attachmentId,
      text: f.caption,
      createdAt: new Date(base + i), // keeps the files in the order asked for
    })),
    skipDuplicates: true,
  });
  const link = await prisma.setting.findUnique({ where: { key: 'whatsapp.link' } });
  const connected = (link?.value as { state?: string } | null)?.state === 'ready';
  // Each file takes a paced send slot (about a second) plus its upload.
  const deadline = Date.now() + (connected ? (o.waitMs ?? 25_000) + 3_000 * (files.length - 1) : 0);
  for (;;) {
    const changed = o.outboundChanged?.(Math.max(0, deadline - Date.now())); // before the read: no lost wake-up
    const rows = await prisma.channelOutbound.findMany({
      where: { dedupeKey: { in: keys } },
      select: { dedupeKey: true, status: true, delivery: true, lastError: true },
    });
    const done = rows.every((r) => r.status === 'SENT' || r.status === 'FAILED');
    if (done || !changed || Date.now() >= deadline) {
      const out = new Map<string, { status: FileStatus; error: string | null }>();
      files.forEach((f, i) => {
        const r = rows.find((x) => x.dedupeKey === keys[i]);
        const status = fileStatus(r);
        out.set(f.key, {
          status,
          error:
            status === 'failed'
              ? (r?.lastError ?? 'WhatsApp reported that it was not delivered')
              : status === 'queued' && !connected
                ? 'WhatsApp is not connected right now; it will be sent when it reconnects'
                : null,
        });
      });
      return out;
    }
    await changed;
  }
}
