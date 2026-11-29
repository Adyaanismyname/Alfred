import { createHash } from 'node:crypto';
import { load } from 'cheerio';

/** The subset of Gmail's message resource we use (kept structural so tests can build fixtures easily). */
export interface RawPart {
  partId?: string | null;
  mimeType?: string | null;
  filename?: string | null;
  headers?: Array<{ name?: string | null; value?: string | null }> | null;
  body?: { attachmentId?: string | null; size?: number | null; data?: string | null } | null;
  parts?: RawPart[] | null;
}
export interface RawMessage {
  id: string;
  threadId: string;
  labelIds?: string[] | null;
  snippet?: string | null;
  internalDate?: string | null;
  historyId?: string | null;
  payload?: RawPart | null;
}

export interface Address {
  name: string | null;
  address: string;
}

export interface MessageMeta {
  id: string;
  threadId: string;
  from: Address;
  to: Address[];
  cc: Address[];
  replyTo: Address | null;
  subject: string;
  date: Date;
  snippet: string;
  labelIds: string[];
  unread: boolean;
  hasAttachments: boolean;
  hasListUnsubscribe: boolean;
  messageIdHeader: string | null;
  references: string | null;
}

export interface AttachmentInfo {
  /** Stable reference within the message ("root" for a message that is itself the file). */
  part: string;
  /** Changes between fetches: use it right after reading the message, never store it. */
  attachmentId: string | null;
  /** Small parts carry their bytes inline (base64url) instead of an attachment id. */
  data: string | null;
  filename: string;
  mimeType: string;
  size: number;
  /** An image embedded in the body (logo, signature), not something the sender attached. */
  inline: boolean;
}

export function header(p: RawPart | null | undefined, name: string): string | null {
  const h = p?.headers?.find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

/** `"Prof. Khan" <khan@nust.edu.pk>, other@x.com` -> addresses. Lower-cases the address part. */
export function parseAddresses(value: string | null | undefined): Address[] {
  if (!value) return [];
  const out: Address[] = [];
  // split on commas that are not inside quotes or angle brackets
  let depth = 0,
    quoted = false,
    cur = '';
  const parts: string[] = [];
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '<') depth++;
    if (!quoted && ch === '>') depth = Math.max(0, depth - 1);
    if (ch === ',' && !quoted && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    const m = s.match(/^(.*?)<([^>]+)>\s*$/);
    const address = (m ? m[2]! : s).trim().toLowerCase();
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(address)) continue;
    const name = m ? m[1]!.trim().replace(/^"|"$/g, '').trim() : '';
    out.push({ name: name || null, address });
  }
  return out;
}

const flat = (parts: RawPart[] | null | undefined): RawPart[] =>
  (parts ?? []).flatMap((p) => [p, ...flat(p.parts)]);

/** Every attached file in a (nested) MIME tree, in document order. */
export function attachmentsOf(payload: RawPart | null | undefined): AttachmentInfo[] {
  return flat(payload ? [payload] : []).flatMap((p) => {
    const disposition = (header(p, 'Content-Disposition') ?? '').toLowerCase();
    const mimeType = (p.mimeType ?? 'application/octet-stream').toLowerCase();
    const bytes = p.body?.attachmentId || p.body?.data;
    // a file has a name, or is explicitly an attachment (some senders omit the name)
    if (!bytes || mimeType.startsWith('multipart/')) return [];
    if (!p.filename && !disposition.startsWith('attachment')) return [];
    const part = p.partId || 'root';
    return [
      {
        part,
        attachmentId: p.body?.attachmentId ?? null,
        data: p.body?.attachmentId ? null : (p.body?.data ?? null),
        filename: decodeHeader(p.filename || `attachment-${part}`),
        mimeType,
        size: p.body?.size ?? 0,
        inline:
          mimeType.startsWith('image/') &&
          (disposition.startsWith('inline') || header(p, 'Content-ID') !== null),
      },
    ];
  });
}

export function parseMeta(m: RawMessage): MessageMeta {
  const p = m.payload;
  const from = parseAddresses(header(p, 'From'))[0] ?? { name: null, address: 'unknown@invalid' };
  const labelIds = m.labelIds ?? [];
  return {
    id: m.id,
    threadId: m.threadId,
    from,
    to: parseAddresses(header(p, 'To')),
    cc: parseAddresses(header(p, 'Cc')),
    replyTo: parseAddresses(header(p, 'Reply-To'))[0] ?? null,
    subject: decodeHeader(header(p, 'Subject') ?? '(no subject)'),
    date: new Date(Number(m.internalDate ?? Date.now())),
    snippet: m.snippet ?? '',
    labelIds,
    unread: labelIds.includes('UNREAD'),
    // metadata-format messages carry no parts: multipart/mixed is how a message with files is sent
    hasAttachments:
      attachmentsOf(p).some((a) => !a.inline) ||
      /^multipart\/mixed/i.test(header(p, 'Content-Type') ?? ''),
    hasListUnsubscribe: header(p, 'List-Unsubscribe') !== null,
    messageIdHeader: header(p, 'Message-ID') ?? header(p, 'Message-Id'),
    references: header(p, 'References'),
  };
}

/** Decode RFC 2047 encoded-words (`=?UTF-8?B?...?=`), which Gmail returns verbatim in some headers. */
export function decodeHeader(v: string): string {
  return v.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_, charset: string, enc: string, text: string) => {
      try {
        const bytes =
          enc.toUpperCase() === 'B'
            ? Buffer.from(text, 'base64')
            : Buffer.from(
                text
                  .replace(/_/g, ' ')
                  .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) =>
                    String.fromCharCode(parseInt(h, 16)),
                  ),
                'latin1',
              );
        return new TextDecoder(charset.toLowerCase() === 'utf-8' ? 'utf-8' : charset).decode(bytes);
      } catch {
        return text;
      }
    },
  );
}

const decodeB64 = (d: string) => Buffer.from(d, 'base64url').toString('utf8');

/** Strip tags/scripts, keep block structure as newlines. */
export function htmlToText(html: string): string {
  const $ = load(html);
  $('script,style,head,noscript').remove();
  $('br').replaceWith('\n');
  $('p,div,li,tr,h1,h2,h3,h4,h5,h6,blockquote').append('\n');
  return $.root().text();
}

// Built from code points (not literals) so no tool can silently rewrite the invisible characters.
const INVISIBLE = new RegExp(
  '[' +
    [
      '\\u0000-\\u0008',
      '\\u000B',
      '\\u000C',
      '\\u000E-\\u001F',
      '\\u007F',
      '\\u200B-\\u200F',
      '\\u202A-\\u202E',
      '\\u2060',
      '\\uFEFF',
    ].join('') +
    ']',
  'g',
);

/** Control characters and zero-width characters have no business in text shown to a model. */
export function cleanText(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')

    .replace(INVISIBLE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Best plain-text rendering of a message body: text/plain if present, else tag-stripped HTML. */
export function extractText(payload: RawPart | null | undefined): string {
  const parts = flat(payload ? [payload] : []);
  const pick = (mime: string) =>
    parts.find((p) => p.mimeType === mime && !p.filename && p.body?.data);
  const plain = pick('text/plain');
  if (plain?.body?.data) return cleanText(decodeB64(plain.body.data));
  const html = pick('text/html');
  if (html?.body?.data) return cleanText(htmlToText(decodeB64(html.body.data)));
  return '';
}

// ---------------------------------------------------------------- drafts

export interface DraftContent {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  threadId?: string | null;
  /** Attached files as Gmail stores them. Part of what the owner approves. */
  attachments?: Array<{ filename: string; mimeType: string; size: number }>;
}

/** A file to attach to a new draft. */
export interface OutgoingFile {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

/** Gmail's limit for everything attached to one email. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const normBody = (b: string) =>
  b
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
const normAddrs = (a: string[]) => [...new Set(a.map((x) => x.trim().toLowerCase()))].sort();

/**
 * Hash of what would actually be sent. Created from the draft *as Gmail stores it*, so the same function
 * yields the same value at creation, at approval-preview time and again right before sending.
 */
export function draftHash(d: DraftContent): string {
  const canonical = JSON.stringify({
    to: normAddrs(d.to),
    cc: normAddrs(d.cc),
    bcc: normAddrs(d.bcc),
    subject: d.subject.trim(),
    body: normBody(d.body),
    threadId: d.threadId ?? null,
    // only when present, so the hash of a draft without files (an approved, scheduled one) never changes
    // shortcut: files are bound by name, type and size, not content; hash the bytes if a same-size swap matters.
    ...(d.attachments?.length
      ? {
          attachments: d.attachments.map((a) => [a.filename, a.mimeType.toLowerCase(), a.size]),
        }
      : {}),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function parseDraftContent(m: RawMessage): DraftContent {
  const p = m.payload;
  const list = (h: string) => parseAddresses(header(p, h)).map((a) => a.address);
  return {
    to: list('To'),
    cc: list('Cc'),
    bcc: list('Bcc'),
    subject: decodeHeader(header(p, 'Subject') ?? ''),
    body: extractText(p),
    threadId: m.threadId,
    attachments: attachmentsOf(p).map(({ filename, mimeType, size }) => ({
      filename,
      mimeType,
      size,
    })),
  };
}

const ADDR_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
export function assertAddress(a: string): string {
  const v = a.trim();
  if (!ADDR_RE.test(v)) throw new Error(`invalid email address: ${a.slice(0, 80)}`);
  return v;
}

function assertNoLineBreaks(name: string, v: string) {
  if (/[\r\n]/.test(v)) throw new Error(`${name} must not contain line breaks`); // header injection
}

const encodeSubject = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;

/** `filename="..."`, or the RFC 2231 form for names that are not plain ASCII. */
function fileParam(key: 'name' | 'filename', name: string): string {
  const clean = name.replace(/[\r\n"\\]+/g, '_');
  return /^[\x20-\x7e]*$/.test(clean)
    ? `${key}="${clean}"`
    : `${key}*=UTF-8''${encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

const b64lines = (data: Uint8Array) =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');

/**
 * RFC 5322 message as the base64url string Gmail's drafts API expects: plain text, or multipart/mixed with the
 * given files attached.
 */
export function buildRaw(
  m: DraftContent & {
    inReplyTo?: string | null;
    references?: string | null;
    files?: OutgoingFile[];
  },
): string {
  const to = m.to.map(assertAddress);
  const cc = m.cc.map(assertAddress);
  const bcc = m.bcc.map(assertAddress);
  if (to.length + cc.length + bcc.length === 0)
    throw new Error('a draft needs at least one recipient');
  if (to.length + cc.length + bcc.length > 20) throw new Error('too many recipients (max 20)');
  for (const [n, v] of [
    ['subject', m.subject],
    ['in-reply-to', m.inReplyTo ?? ''],
    ['references', m.references ?? ''],
  ] as const)
    assertNoLineBreaks(n, v);
  if (m.subject.length > 300) throw new Error('subject too long');
  if (m.body.length > 50_000) throw new Error('body too long');
  const headers = [
    `To: ${to.join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
    ...(bcc.length ? [`Bcc: ${bcc.join(', ')}`] : []),
    `Subject: ${encodeSubject(m.subject)}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references ? [`References: ${m.references}`] : []),
    'MIME-Version: 1.0',
  ];
  const text = b64lines(Buffer.from(m.body.replace(/\r?\n/g, '\r\n'), 'utf8'));
  const textHead = 'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64';
  const files = m.files ?? [];
  if (!files.length)
    return Buffer.from(`${headers.join('\r\n')}\r\n${textHead}\r\n\r\n${text}`, 'utf8').toString(
      'base64url',
    );
  if (files.length > 10) throw new Error('too many attachments (max 10)');
  if (files.reduce((n, f) => n + f.data.byteLength, 0) > MAX_ATTACHMENT_BYTES)
    throw new Error('attachments are over Gmail’s 25 MB limit');
  const boundary = `alfred-${createHash('sha256').update(text).digest('hex').slice(0, 24)}`;
  const parts = [
    `${textHead}\r\n\r\n${text}`,
    ...files.map((f) => {
      const mime = /^[\w.+-]+\/[\w.+-]+$/.test(f.mimeType)
        ? f.mimeType
        : 'application/octet-stream';
      return [
        `Content-Type: ${mime}; ${fileParam('name', f.filename)}`,
        `Content-Disposition: attachment; ${fileParam('filename', f.filename)}`,
        'Content-Transfer-Encoding: base64',
        '',
        b64lines(f.data),
      ].join('\r\n');
    }),
  ];
  const body = parts.map((p) => `--${boundary}\r\n${p}\r\n`).join('') + `--${boundary}--\r\n`;
  return Buffer.from(
    `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${body}`,
    'utf8',
  ).toString('base64url');
}
