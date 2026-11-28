/** Split long text on paragraph, then line, then word boundaries so each message stays readable. */
export function splitMessage(text: string, max = 3000): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(
      window.lastIndexOf('\n\n'),
      window.lastIndexOf('\n'),
      window.lastIndexOf('. '),
    );
    if (cut < max * 0.5) cut = window.lastIndexOf(' ');
    if (cut < max * 0.3) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const isRule = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);

/**
 * Chat apps show plain text with *bold* and _italic_ only, so markdown a model slips in is rendered down: a table becomes
 * one line per row, headings and **bold** become *bold*. Presentation only; the wording stays the model's.
 */
export function toChatText(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (isTableRow(l) && i + 1 < lines.length && isRule(lines[i + 1]!)) {
      i++; // the header row and its |---| rule are dropped; rows carry the values
      while (i + 1 < lines.length && isTableRow(lines[i + 1]!))
        out.push(`- ${cells(lines[++i]!).filter(Boolean).join(' · ')}`);
      continue;
    }
    out.push(l.replace(/^#{1,6}\s+(.+?)\s*#*$/, '*$1*'));
  }
  return out
    .join('\n')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_');
}
