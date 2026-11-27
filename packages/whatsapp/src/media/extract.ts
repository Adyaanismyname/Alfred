import { extractText as pdfText, getDocumentProxy } from 'unpdf';

export interface Extracted {
  text: string;
  source: 'text' | 'pdf';
  truncated: boolean;
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-ndjson))/;
const TEXT_EXT =
  /\.(txt|md|markdown|csv|tsv|json|ndjson|xml|ya?ml|log|ini|toml|html?|ics|vcf|eml)$/i;
const HARD_CAP = 400_000;

/** Pull text out of the document types we can read deterministically. Anything else returns null (stored, not read). */
export async function extractDocument(
  mimetype: string,
  filename: string,
  data: Uint8Array,
): Promise<Extracted | null> {
  const mime = mimetype.split(';')[0]!.trim().toLowerCase();
  if (mime === 'application/pdf' || /\.pdf$/i.test(filename)) {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await pdfText(pdf, { mergePages: true });
    const t = (Array.isArray(text) ? text.join('\n') : text).trim();
    return t ? { text: t.slice(0, HARD_CAP), source: 'pdf', truncated: t.length > HARD_CAP } : null;
  }
  if (TEXT_TYPES.test(mime) || TEXT_EXT.test(filename)) {
    const t = new TextDecoder('utf-8', { fatal: false }).decode(data).replace(/\0/g, '');
    return { text: t.slice(0, HARD_CAP), source: 'text', truncated: t.length > HARD_CAP };
  }
  return null;
}
