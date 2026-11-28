import type { CliProgramSpec, FlagDoc, Operation, ParsedArgs } from './types.js';

export type Validation =
  | { ok: true; command: string; operation: Operation; argv: string[]; parsed: ParsedArgs }
  | { ok: false; reason: string };

const MAX_ARGS = 64;
const MAX_ARG_CHARS = 8000;

/** The command a token list names: the longest allowed (or known) prefix of leading words. */
export function commandOf(spec: CliProgramSpec, args: string[]): string | null {
  const words: string[] = [];
  for (const a of args) {
    if (a.startsWith('-') || words.length === 3) break;
    words.push(a);
  }
  for (let n = words.length; n > 0; n--) {
    const c = words.slice(0, n).join(' ');
    if (c in spec.commands) return c;
  }
  return null;
}

/**
 * Validates a structured argument list for one program and rewrites it into a canonical form: every flag in its long
 * form, so the runner can re-check it without documentation. `docs` are the command's documented flags; without them
 * only long flags are accepted. No shell is ever involved, so quoting and metacharacters are plain text.
 */
export function validateArgs(spec: CliProgramSpec, args: string[], docs?: FlagDoc[]): Validation {
  if (!Array.isArray(args) || args.length === 0) return { ok: false, reason: 'no arguments' };
  if (args.length > MAX_ARGS) return { ok: false, reason: `at most ${MAX_ARGS} arguments` };
  for (const a of args) {
    if (typeof a !== 'string') return { ok: false, reason: 'arguments must be strings' };
    if (a.length > MAX_ARG_CHARS) return { ok: false, reason: 'an argument is too long' };
    if (a.includes('\0')) return { ok: false, reason: 'an argument contains a NUL byte' };
  }
  const command = commandOf(spec, args);
  if (!command)
    return {
      ok: false,
      reason: `"${args.slice(0, 2).join(' ')}" is not an allowed ${spec.name} command (see cli_search)`,
    };
  const known = [...(docs ?? []), ...spec.inheritedFlags];
  const byLong = new Map(known.map((f) => [f.long, f]));
  const byShort = new Map(known.filter((f) => f.short).map((f) => [f.short!, f]));

  const rest = args.slice(command.split(' ').length);
  const parsed: ParsedArgs = { flags: [], positionals: [] };
  const argv = command.split(' ');
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === '--') {
      parsed.positionals.push(...rest.slice(i + 1));
      argv.push('--', ...rest.slice(i + 1));
      break;
    }
    if (!t.startsWith('-') || t === '-' || /^-\d/.test(t)) {
      parsed.positionals.push(t);
      argv.push(t);
      continue;
    }
    let doc: FlagDoc | undefined;
    let value: string | undefined;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq < 0 ? t : t.slice(0, eq);
      if (eq >= 0) value = t.slice(eq + 1);
      doc = byLong.get(name) ?? (docs ? undefined : { long: name, takesValue: eq >= 0 });
      if (!doc)
        return { ok: false, reason: `${name} is not a documented flag of ${spec.name} ${command}` };
    } else {
      doc = byShort.get(t.slice(0, 2));
      if (!doc)
        return {
          ok: false,
          reason: `${t.slice(0, 2)} is not a documented flag of ${spec.name} ${command}; use the long form (see cli_help)`,
        };
      if (t.length > 2) {
        if (!doc.takesValue)
          return { ok: false, reason: `combine no flags: write ${t} as separate flags` };
        value = t.slice(2).replace(/^=/, '');
      }
    }
    if (spec.deniedFlags.includes(doc.long))
      return {
        ok: false,
        reason: `${doc.long} is not allowed (it reads files, opens programs or changes host)`,
      };
    if (doc.takesValue && value === undefined) {
      if (i + 1 >= rest.length) return { ok: false, reason: `${doc.long} needs a value` };
      value = rest[++i]!;
    }
    parsed.flags.push({ name: doc.long, value: value ?? true });
    argv.push(value === undefined ? doc.long : `${doc.long}=${value}`);
  }
  const why = spec.check?.(command, parsed);
  if (why) return { ok: false, reason: why };
  return { ok: true, command, operation: spec.commands[command]!, argv, parsed };
}
