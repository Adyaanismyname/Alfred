import { inflateRawSync } from 'node:zlib';
import { extractText as pdfText, getDocumentProxy } from 'unpdf';

/**
 * Deterministic text extraction for the document types Alfred can read: PDF (with `[page N]` markers), DOCX,
 * PPTX (with `[slide N]` markers) and plain text. Nothing is ever executed: macros, scripts and notebooks are
 * either read as plain text or not read at all. Extracted text is UNTRUSTED content.
 */
export interface Extracted {
  text: string;
  source: 'text' | 'pdf' | 'docx' | 'pptx';
  truncated: boolean;
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-ndjson|x-ipynb\+json))/;
const TEXT_EXT =
  /\.(txt|md|markdown|csv|tsv|json|ndjson|xml|ya?ml|log|ini|toml|html?|ics|vcf|eml|ipynb|py|java|c|cpp|h|hpp|js|ts|m|r|sql|tex)$/i;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const HARD_CAP = 400_000;
/** Zip-bomb guard: never inflate more than this, whatever the archive claims. */
const MAX_UNZIPPED = 50 * 1024 * 1024;

const done = (text: string, source: Extracted['source']): Extracted | null => {
  const t = text.trim();
  return t ? { text: t.slice(0, HARD_CAP), source, truncated: t.length > HARD_CAP } : null;
};

/** Which reader a file needs, from its magic bytes first (a declared type is only a hint). */
export function documentKind(
  mimetype: string,
  filename: string,
  data: Uint8Array,
): Extracted['source'] | null {
  const mime = mimetype.split(';')[0]!.trim().toLowerCase();
  const head = Buffer.from(data.subarray(0, 5)).toString('latin1');
  if (head === '%PDF-') return 'pdf';
  if (head.startsWith('PK\x03\x04')) {
    if (mime === DOCX_MIME || /\.docx$/i.test(filename)) return 'docx';
    if (mime === PPTX_MIME || /\.pptx$/i.test(filename)) return 'pptx';
    return null; // other archives (zip, xlsx...) are delivered, not read
  }
  if (mime === 'application/pdf' || /\.(pdf|docx|pptx)$/i.test(filename)) return null; // claims a type it isn't
  if (TEXT_TYPES.test(mime) || TEXT_EXT.test(filename)) return 'text';
  return null;
}

/** Pull text out of the document types we can read deterministically. Anything else returns null (stored, not read). */
export async function extractDocument(
  mimetype: string,
  filename: string,
  data: Uint8Array,
): Promise<Extracted | null> {
  const kind = documentKind(mimetype, filename, data);
  if (kind === 'pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await pdfText(pdf, { mergePages: false });
    const pages = Array.isArray(text) ? text : [text];
    return done(
      pages
        .map((p, i) => (p.trim() ? `[page ${i + 1}]\n${p.trim()}` : ''))
        .filter(Boolean)
        .join('\n\n'),
      'pdf',
    );
  }
  if (kind === 'docx') {
    const xml = readZip(data, (n) => n === 'word/document.xml').get('word/document.xml');
    return xml ? done(ooxmlText(xml, 'w'), 'docx') : null;
  }
  if (kind === 'pptx') {
    const slides = [...readZip(data, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))]
      .map(([n, xml]) => [Number(/(\d+)\.xml$/.exec(n)![1]), xml] as const)
      .sort((a, b) => a[0] - b[0]);
    return done(
      slides
        .map(([n, xml]) => {
          const t = ooxmlText(xml, 'a').trim();
          return t ? `[slide ${n}]\n${t}` : '';
        })
        .filter(Boolean)
        .join('\n\n'),
      'pptx',
    );
  }
  if (kind === 'text')
    return done(new TextDecoder('utf-8', { fatal: false }).decode(data).replace(/\0/g, ''), 'text');
  return null;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Text of a WordprocessingML (`w`) or DrawingML (`a`) part: paragraphs become lines; field codes are dropped. */
function ooxmlText(xml: string, ns: 'w' | 'a'): string {
  return decodeEntities(
    xml
      .replace(/<w:(instrText|delText)\b[^>]*>[\s\S]*?<\/w:\1>/g, '')
      .replace(new RegExp(`</${ns}:p>`, 'g'), '\n')
      .replace(new RegExp(`<${ns}:(tab)\\b[^>]*/>`, 'g'), '\t')
      .replace(new RegExp(`<${ns}:(br|cr)\\b[^>]*/>`, 'g'), '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * Minimal ZIP reader (stored and deflated entries, no ZIP64) for the few XML parts we need. Bounded: at most
 * MAX_UNZIPPED bytes are inflated in total, so a zip bomb fails instead of exhausting memory.
 */
export function readZip(data: Uint8Array, want: (name: string) => boolean): Map<string, string> {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--)
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  let budget = MAX_UNZIPPED;
  for (let i = 0; i < count && p + 46 <= b.length; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = b.readUInt16LE(p + 10);
    const csize = b.readUInt32LE(p + 20);
    const usize = b.readUInt32LE(p + 24);
    const nlen = b.readUInt16LE(p + 28);
    const elen = b.readUInt16LE(p + 30);
    const clen = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (!want(name)) continue;
    if (local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50)
      throw new Error('corrupt zip entry');
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + csize);
    if (usize > budget) throw new Error('archive expands beyond the size limit');
    const bytes =
      method === 0
        ? raw
        : method === 8
          ? inflateRawSync(raw, { maxOutputLength: budget })
          : undefined;
    if (!bytes) continue; // unsupported compression: skip the part
    budget -= bytes.length;
    out.set(name, bytes.toString('utf8'));
  }
  return out;
}
