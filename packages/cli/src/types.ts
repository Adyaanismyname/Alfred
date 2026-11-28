/** What a command does to the outside world. Decided by code-reviewed program specs, never by docs or the model. */
export type Operation = 'read' | 'write';

/** One flag as the program documents it. */
export interface FlagDoc {
  long: string; // --repo
  short?: string; // -R
  takesValue: boolean;
}

/** Documentation for one command, from the program's own help output (never from command results or the model). */
export interface CommandDoc {
  command: string; // "pr view" (without the program name)
  usage: string;
  summary: string;
  flags: FlagDoc[];
  /** The flag lines exactly as documented (for cli_help). */
  flagText: string;
  examples?: string;
  jsonFields?: string[];
}

export interface CliProgramSpec {
  name: string;
  /** Absolute path of the binary inside the runner. Nothing else is ever executed. */
  binary: string;
  /** One line for cli_list. */
  description: string;
  /** Searchable, code-reviewed notes per top-level command group (helps natural-language search). */
  useCases: Record<string, string>;
  /** Runner environment variables handed to the child (its credentials). Nothing else from the runner's env is. */
  credentialEnv: string[];
  /** The complete child environment apart from credentials. `home` is an empty per-run directory. */
  env(home: string): Record<string, string>;
  versionArgs: string[];
  parseVersion(stdout: string): string | null;
  /** One safe command printing documentation for every command. */
  referenceArgs: string[];
  parseReference(stdout: string): CommandDoc[];
  helpArgs(command: string): string[];
  parseHelp(command: string, stdout: string): Partial<CommandDoc>;
  /** Allowed commands and what they do. Anything not listed is refused. */
  commands: Record<string, Operation>;
  /** Flags (long form) refused on every command: file access, browsers, editors, other hosts. */
  deniedFlags: string[];
  /** Flags every command accepts although its own docs do not list them. */
  inheritedFlags: FlagDoc[];
  /** Program-specific argument rules (e.g. a read-only API). Return a reason to refuse. */
  check?(command: string, args: ParsedArgs): string | null;
  /** Extra patterns scrubbed from every output (credential formats). */
  secretPatterns: RegExp[];
}

export interface ParsedArgs {
  /** Flags in long form with their value (true for booleans). */
  flags: Array<{ name: string; value: string | true }>;
  positionals: string[];
}
