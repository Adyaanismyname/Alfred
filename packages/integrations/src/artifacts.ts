import { createHash } from 'node:crypto';
import type { PrismaClient } from '@alfred/database';
import { extractDocument, readZip } from './documents.js';

/**
 * The artifact store: every file Alfred keeps (owner uploads, LMS and Gmail downloads, generated reports) goes
 * through here. Bytes and metadata live in the `attachments` table (Postgres: persistent across deploys, backed up
 * with everything else). The model only ever sees an id and metadata, never the bytes.
 */
export type ArtifactSource = 'whatsapp' | 'lms' | 'gmail' | 'generated';

/** Downloaded copies can be fetched again, so only they expire and are evicted to stay under the quota. */
const REFETCHABLE: ArtifactSource[] = ['lms', 'gmail'];

export interface ArtifactLimits {
  /** Largest single file (default 25 MB, Gmail's own attachment limit). */
  maxBytes?: number;
  /** Total stored bytes before downloaded copies are evicted, least recently used first (default 500 MB). */
  quotaBytes?: number;
  /** Downloaded copies are deleted this long after their last use (default 30 days). */
  retentionDays?: number;
  now?: () => Date;
}

/** A file that cannot be stored or handed out. The message is safe to show the model. */
export class ArtifactError extends Error {}

export interface NewArtifact {
  direction: 'IN' | 'OUT';
  source: ArtifactSource;
  sourceRef?: string;
  filename: string;
  mimeType: string;
  data: Uint8Array;
  /** Extract text deterministically (PDF, DOCX, PPTX, text) so it can be read later. Nothing is executed. */
  extract?: boolean;
  text?: string | null;
  textSource?: string | null;
  caption?: string | null;
}

export interface ArtifactRef {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  text: string | null;
  textSource: string | null;
  /** Already stored: nothing was written. */
  reused: boolean;
}

const REF_SELECT = {
  id: true,
  filename: true,
  mimeType: true,
  sizeBytes: true,
  sha256: true,
  text: true,
  textSource: true,
} as const;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type Kind = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'zip' | 'png' | 'jpg';
const KIND_MIME: Record<Kind, string> = {
  pdf: 'application/pdf',
  docx: DOCX,
  pptx: PPTX,
  xlsx: XLSX,
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
};
/** Extensions that are fine for a sniffed kind (macro-enabled and template variants keep their own name). */
const FAMILY: Record<Kind, RegExp> = {
  pdf: /^pdf$/,
  docx: /^(docx|docm|dotx|dotm)$/,
  pptx: /^(pptx|pptm|ppsx|ppsm|potx|potm)$/,
  xlsx: /^(xlsx|xlsm|xltx|xltm)$/,
  zip: /^(?!(pdf|docx|pptx|xlsx|png|jpe?g|txt)$).+$/, // any archive name except one claiming another type
  png: /^png$/,
  jpg: /^jpe?g$/,
};
/** When the sender's type is generic, the extension decides. */
const EXT_MIME: Record<string, string> = {
  pdf: KIND_MIME.pdf,
  docx: DOCX,
  pptx: PPTX,
  xlsx: XLSX,
  zip: 'application/zip',
  doc: 'application/msword',
  ppt: 'application/vnd.ms-powerpoint',
  xls: 'application/vnd.ms-excel',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  json: 'application/json',
  html: 'text/html',
  rtf: 'application/rtf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};
/** Programs and scripts Windows/Android would run on open. Refused: Alfred handles documents, not software. */
const EXECUTABLE_EXT = /\.(exe|msi|bat|cmd|com|scr|pif|cpl|ps1|vbs|vbe|wsf|jse|lnk|hta|apk|dll)$/i;

/** A filename safe to store and send: no path separators, control characters or leading dots; extension kept. */
export function safeFilename(n: string): string {
  const s = n
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\p{Cc}+/gu, '')
    .replace(/^[.\s]+/, '')
    .trim();
  return (s.length > 120 ? s.slice(-120) : s) || 'file';
}

function sniff(data: Uint8Array): Kind | 'executable' | null {
  const b = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 8));
  const hex = b.toString('hex');
  if (b.toString('latin1', 0, 5) === '%PDF-') return 'pdf';
  if (hex.startsWith('89504e47')) return 'png';
  if (hex.startsWith('ffd8ff')) return 'jpg';
  if (hex.startsWith('4d5a') || hex.startsWith('7f454c46') || /^(cffaedfe|feedfacf)/.test(hex))
    return 'executable'; // PE (MZ), ELF, Mach-O
  if (hex.startsWith('504b0304')) {
    const names: string[] = [];
    try {
      // names only: nothing is inflated
      readZip(data, (n) => {
        names.push(n);
        return false;
      });
    } catch {
      return 'zip';
    }
    if (names.some((n) => n.startsWith('word/'))) return 'docx';
    if (names.some((n) => n.startsWith('ppt/'))) return 'pptx';
    if (names.some((n) => n.startsWith('xl/'))) return 'xlsx';
    if (names.includes('AndroidManifest.xml')) return 'executable';
    return 'zip';
  }
  return null;
}

/**
 * The real type of a file from its bytes (the sender's type and name are only hints), with a name whose
 * extension matches it. Executables are refused.
 */
export function inspectFile(
  filename: string,
  declaredMime: string,
  data: Uint8Array,
): { filename: string; mimeType: string } {
  let name = safeFilename(filename);
  const declared = (declaredMime.split(';')[0] ?? '').trim().toLowerCase();
  const kind = sniff(data);
  if (kind === 'executable' || EXECUTABLE_EXT.test(name))
    throw new ArtifactError('executable files are not handled');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  const generic = !declared || declared === 'application/octet-stream' || !declared.includes('/');
  if (!kind)
    return {
      filename: name,
      mimeType: (generic ? EXT_MIME[ext] : declared) ?? 'application/octet-stream',
    };
  if (!FAMILY[kind].test(ext)) {
    // missing or wrong extension: a name that claims another known type loses that claim
    name = `${ext && EXT_MIME[ext] ? name.slice(0, dot) : name}.${kind}`;
    return { filename: name, mimeType: KIND_MIME[kind] };
  }
  const exact = ext === kind || (kind === 'jpg' && ext === 'jpeg');
  return { filename: name, mimeType: exact || generic ? KIND_MIME[kind] : declared };
}

export class ArtifactStore {
  readonly maxBytes: number;
  private readonly quotaBytes: number;
  private readonly retentionMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaClient,
    o: ArtifactLimits = {},
  ) {
    this.maxBytes = o.maxBytes ?? 25 * 1024 * 1024;
    this.quotaBytes = o.quotaBytes ?? 500 * 1024 * 1024;
    this.retentionMs = (o.retentionDays ?? 30) * 86_400_000;
    this.now = o.now ?? (() => new Date());
  }

  private expiry(source: ArtifactSource) {
    return REFETCHABLE.includes(source) ? new Date(this.now().getTime() + this.retentionMs) : null;
  }

  /** Checks the size limit before a download starts, from the size the source declares. */
  assertSize(bytes: number | null | undefined) {
    if (bytes && bytes > this.maxBytes)
      throw new ArtifactError(
        `the file is ${(bytes / 1048576).toFixed(1)} MB, over the ${Math.round(this.maxBytes / 1048576)} MB limit`,
      );
  }

  /** Store a file. The same bytes under the same name from the same source are stored once. */
  async put(a: NewArtifact): Promise<ArtifactRef> {
    if (!a.data.byteLength) throw new ArtifactError('the file is empty');
    this.assertSize(a.data.byteLength);
    const { filename, mimeType } = inspectFile(a.filename, a.mimeType, a.data);
    const sha256 = createHash('sha256').update(a.data).digest('hex');
    const expiresAt = this.expiry(a.source);
    const same = await this.prisma.attachment.findFirst({
      where: { sha256, filename, source: a.source },
      select: REF_SELECT,
    });
    if (same) {
      await this.prisma.attachment.update({
        where: { id: same.id },
        data: { expiresAt, ...(a.sourceRef ? { sourceRef: a.sourceRef } : {}) },
      });
      return { ...same, reused: true };
    }
    await this.cleanup(a.data.byteLength, REFETCHABLE.includes(a.source));
    // Reading is deterministic and local; nothing in the file is ever executed.
    const ex = a.extract
      ? await extractDocument(mimeType, filename, a.data).catch(() => null)
      : null;
    const row = await this.prisma.attachment.create({
      data: {
        direction: a.direction,
        source: a.source,
        sourceRef: a.sourceRef ?? null,
        expiresAt,
        filename,
        mimeType,
        sizeBytes: a.data.byteLength,
        sha256,
        data: new Uint8Array(a.data),
        text: a.extract ? (ex?.text ?? null) : (a.text ?? null),
        textSource: a.extract ? (ex?.source ?? null) : (a.textSource ?? null),
        caption: a.caption ?? null,
      },
      select: REF_SELECT,
    });
    return { ...row, reused: false };
  }

  /** A stored copy of something from a source, if it is still there (its retention restarts). */
  async findSource(source: ArtifactSource, sourceRef: string): Promise<ArtifactRef | null> {
    const row = await this.prisma.attachment.findFirst({
      where: { source, sourceRef },
      orderBy: { createdAt: 'desc' },
      select: REF_SELECT,
    });
    if (!row) return null;
    await this.prisma.attachment.update({
      where: { id: row.id },
      data: { expiresAt: this.expiry(source) },
    });
    return { ...row, reused: true };
  }

  /**
   * Deletes expired downloads, then evicts the least recently used downloads until `incoming` more bytes fit the
   * quota. A file still waiting to be sent is never deleted. With `strict`, a file that still does not fit is refused.
   */
  async cleanup(incoming = 0, strict = false): Promise<number> {
    const p = this.prisma;
    const busy = (
      await p.channelOutbound.findMany({
        where: { attachmentId: { not: null }, status: { in: ['PENDING', 'SENDING'] } },
        select: { attachmentId: true },
      })
    ).map((o) => o.attachmentId!);
    const expired = await p.attachment.deleteMany({
      where: {
        source: { in: REFETCHABLE },
        expiresAt: { lt: this.now() },
        id: { notIn: busy },
      },
    });
    const total = (await p.attachment.aggregate({ _sum: { sizeBytes: true } }))._sum.sizeBytes ?? 0;
    let over = total + incoming - this.quotaBytes;
    let evicted = 0;
    if (over > 0) {
      const rows = await p.attachment.findMany({
        where: { source: { in: REFETCHABLE }, id: { notIn: busy } },
        select: { id: true, sizeBytes: true },
        orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
      });
      const drop: string[] = [];
      for (const r of rows) {
        if (over <= 0) break;
        drop.push(r.id);
        over -= r.sizeBytes;
      }
      evicted = (await p.attachment.deleteMany({ where: { id: { in: drop } } })).count;
    }
    if (strict && over > 0)
      throw new ArtifactError(
        'Alfred’s file storage is full (owner uploads and reports use it up)',
      );
    return expired.count + evicted;
  }
}
