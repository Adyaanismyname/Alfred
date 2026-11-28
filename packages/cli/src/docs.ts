import type { CommandDoc, FlagDoc } from './types.js';

// "  -R, --repo [HOST/]OWNER/REPO   Select another repository"  /  "      --web   Open in the browser"
// gh >= 2.8x prints booleans as "--web[=true|false]".
const FLAG_LINE =
  /^\s+(?:(-[A-Za-z0-9]), )?(--[A-Za-z0-9][\w-]*)(\[=[^\]]*\])?(?: (\S+))?(?:\s{2,}(.*))?$/;

export function parseFlags(text: string): FlagDoc[] {
  const out: FlagDoc[] = [];
  for (const line of text.split('\n')) {
    const m = FLAG_LINE.exec(line);
    if (m)
      out.push({
        long: m[2]!,
        ...(m[1] ? { short: m[1] } : {}),
        takesValue: !m[3] && Boolean(m[4]),
      });
  }
  return out;
}

/** "gh pr view [<number> | <url>] [flags]" -> "pr view". `depth` caps the words (a bare placeholder is not one). */
export function commandFromUsage(program: string, usage: string, depth = 3): string | null {
  const words = usage.trim().split(/\s+/);
  if (words[0] !== program) return null;
  const cmd: string[] = [];
  for (const w of words.slice(1, 1 + depth)) {
    if (!/^[a-z][a-z0-9-]*$/.test(w)) break;
    cmd.push(w);
  }
  return cmd.length ? cmd.join(' ') : null;
}

/**
 * Parses a markdown command manual of the shape `gh help reference` prints: one `##`/`###`/`####` heading per command
 * holding its usage in backticks, a one-line summary, then its flag lines.
 */
export function parseMarkdownReference(program: string, text: string): CommandDoc[] {
  const out: CommandDoc[] = [];
  // The heading level is the command depth: "## gh pr", "### gh pr view", "#### gh repo deploy-key list".
  const parts = text.split(/^(#{2,4}) /m);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const b = parts[i + 1]!;
    // `gh pr view [<number>]` (older gh) or the bare usage line (newer gh)
    const usage = /^`([^`]+)`/.exec(b)?.[1] ?? b.split('\n')[0]!.trim();
    if (!usage) continue;
    const command = commandFromUsage(program, usage, parts[i]!.length - 1);
    if (!command) continue;
    const lines = b.split('\n').slice(1);
    const summary = lines.find((l) => l.trim() && !/^\s+-/.test(l))?.trim() ?? '';
    const flagText = lines.filter((l) => FLAG_LINE.test(l)).join('\n');
    out.push({ command, usage, summary, flags: parseFlags(flagText), flagText });
  }
  // A heading can repeat (an alias section); keep the first, which carries the flags.
  return [...new Map(out.reverse().map((d) => [d.command, d])).values()].reverse();
}

/** Splits cobra-style help (USAGE / FLAGS / INHERITED FLAGS / JSON FIELDS / EXAMPLES ...) into sections. */
export function helpSections(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key = 'DESCRIPTION';
  for (const line of text.split('\n')) {
    const h = /^([A-Z][A-Z ]+)$/.exec(line.trimEnd());
    if (h) {
      key = h[1]!.trim();
      continue;
    }
    out[key] = (out[key] ? out[key] + '\n' : '') + line;
  }
  for (const k of Object.keys(out)) out[k] = out[k]!.replace(/^\n+|\s+$/g, '');
  return out;
}

export function parseCobraHelp(text: string): Partial<CommandDoc> {
  const s = helpSections(text);
  const flagText = [s.FLAGS, s['INHERITED FLAGS']].filter(Boolean).join('\n');
  const json = s['JSON FIELDS']
    ?.split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    ...(s.DESCRIPTION ? { summary: s.DESCRIPTION.split('\n')[0]!.trim() } : {}),
    ...(s.USAGE ? { usage: s.USAGE.trim() } : {}),
    ...(flagText ? { flagText, flags: parseFlags(flagText) } : {}),
    ...(s.EXAMPLES ? { examples: s.EXAMPLES } : {}),
    ...(json?.length ? { jsonFields: json } : {}),
  };
}
