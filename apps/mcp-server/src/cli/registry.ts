import type { CliCommand, PrismaClient } from '@alfred/database';
import type { CliProgramSpec, CommandDoc, FlagDoc } from '@alfred/cli';
import type { Logger } from '@alfred/observability';
import type { CliRunner } from './runner-client.js';

export interface SearchHit {
  program: string;
  command: string;
  usage: string;
  summary: string;
  operation: string;
}

/** Re-check the installed version this often (a redeploy with a newer CLI rebuilds the docs). */
const VERSION_CHECK_MS = 6 * 3600_000;

/**
 * Searchable command knowledge in Postgres. Only the program's own documentation (its reference and `--help`) is
 * stored, only for commands the spec allows, and always tagged with the installed version it came from.
 */
export class CliRegistry {
  private syncing = new Map<string, Promise<void>>();
  /** Help already returned per run (correlation id). Lives here: the MCP server is rebuilt for every request. */
  private shown = new Map<string, Set<string>>();
  constructor(
    private readonly prisma: PrismaClient,
    private readonly runner: CliRunner,
    private readonly programs: Record<string, CliProgramSpec>,
    private readonly log?: Logger,
  ) {}

  /** Make sure every program's docs match its installed version. Single-flight per program. */
  async syncAll(o: { force?: boolean } = {}): Promise<void> {
    await Promise.all(Object.values(this.programs).map((p) => this.sync(p, o.force)));
  }

  /** Re-check versions if the last check is old (cheap: one `--version`). */
  async ensureFresh(): Promise<void> {
    const rows = await this.prisma.cliProgram.findMany();
    const stale = Object.keys(this.programs).filter((n) => {
      const r = rows.find((x) => x.name === n);
      return (
        !r?.docsSyncedAt || !r.docsVersion || Date.now() - r.updatedAt.getTime() > VERSION_CHECK_MS
      );
    });
    if (stale.length) await this.syncAll();
  }

  private sync(spec: CliProgramSpec, force = false): Promise<void> {
    const running = this.syncing.get(spec.name);
    if (running) return running;
    const p = this.doSync(spec, force).finally(() => this.syncing.delete(spec.name));
    this.syncing.set(spec.name, p);
    return p;
  }

  private async doSync(spec: CliProgramSpec, force: boolean): Promise<void> {
    const info = (await this.runner.programs()).find((x) => x.name === spec.name);
    const version = info?.version ?? null;
    const row = await this.prisma.cliProgram.upsert({
      where: { name: spec.name },
      create: { name: spec.name, version, lastError: version ? null : 'not installed' },
      update: { version, lastError: version ? null : 'not installed' },
    });
    if (!version) return;
    if (!force && row.docsVersion === version) return;
    const r = await this.runner.docs(spec.name);
    const docs = r.exitCode === 0 ? spec.parseReference(r.stdout) : [];
    const allowed = docs.filter((d) => d.command in spec.commands);
    if (!allowed.length) {
      await this.prisma.cliProgram.update({
        where: { name: spec.name },
        data: { lastError: 'its reference could not be read' },
      });
      this.log?.warn({ program: spec.name, exitCode: r.exitCode }, 'cli reference unreadable');
      return;
    }
    const now = new Date();
    const source = [spec.name, ...spec.referenceArgs].join(' ');
    await this.prisma.$transaction(async (tx) => {
      // A new version invalidates everything, including cached --help pages.
      await tx.cliCommand.deleteMany({ where: { program: spec.name } });
      await tx.cliCommand.createMany({
        data: allowed.map((d) => ({
          program: spec.name,
          command: d.command,
          summary: d.summary,
          usage: d.usage,
          flags: d.flagText,
          flagDocs: d.flags as unknown as object,
          jsonFields: [],
          useCases: spec.useCases[d.command.split(' ')[0]!] ?? '',
          operation: spec.commands[d.command]!,
          version,
          source,
          verifiedAt: now,
        })),
      });
      await tx.cliProgram.update({
        where: { name: spec.name },
        data: { docsVersion: version, docsSyncedAt: now, lastError: null },
      });
    });
    await this.reindex(spec.name);
    this.log?.info({ program: spec.name, version, commands: allowed.length }, 'cli docs synced');
  }

  private reindex(program: string, command?: string) {
    return this.prisma.$executeRaw`
      UPDATE cli_commands SET search =
        setweight(to_tsvector('english', program || ' ' || replace(command, '-', ' ')), 'A') ||
        setweight(to_tsvector('english', summary), 'A') ||
        setweight(to_tsvector('english', "useCases"), 'B') ||
        setweight(to_tsvector('english', flags), 'C') ||
        setweight(to_tsvector('english', coalesce(examples, '')), 'D')
      WHERE program = ${program} AND (${command ?? null}::text IS NULL OR command = ${command ?? null})`;
  }

  /**
   * Relevance-ranked search. Any query word may match (OR), so natural language works; more matched and better-placed
   * words rank higher. Returns one page plus the total so the model can page or narrow.
   */
  async search(
    query: string,
    o: { program?: string; limit: number; offset: number },
  ): Promise<{ total: number; hits: SearchHit[] }> {
    const rows = await this.prisma.$queryRaw<Array<SearchHit & { total: bigint }>>`
      WITH q AS (
        SELECT nullif(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | '), '')::tsquery AS q
      )
      SELECT program, command, usage, summary, operation, count(*) OVER () AS total
      FROM cli_commands, q
      WHERE q.q IS NOT NULL AND search @@ q.q AND (${o.program ?? null}::text IS NULL OR program = ${o.program ?? null})
      ORDER BY ts_rank(search, q.q) DESC, command
      LIMIT ${o.limit} OFFSET ${o.offset}`;
    return {
      total: Number(rows[0]?.total ?? 0),
      hits: rows.map(({ total: _t, ...h }) => h),
    };
  }

  get(program: string, command: string): Promise<CliCommand | null> {
    return this.prisma.cliCommand.findUnique({ where: { program_command: { program, command } } });
  }

  /** The command's full help, read once per installed version from `--help` and cached. */
  async help(spec: CliProgramSpec, command: string): Promise<CliCommand | null> {
    const row = await this.get(spec.name, command);
    if (!row || row.helpAt) return row;
    const r = await this.runner.docs(spec.name, command);
    if (r.exitCode !== 0) return row;
    const h: Partial<CommandDoc> = spec.parseHelp(command, r.stdout);
    const flags = mergeFlags(row.flagDocs as unknown as FlagDoc[], h.flags ?? []);
    const updated = await this.prisma.cliCommand.update({
      where: { id: row.id },
      data: {
        ...(h.usage ? { usage: h.usage } : {}),
        ...(h.flagText ? { flags: h.flagText } : {}),
        flagDocs: flags as unknown as object,
        examples: h.examples ?? null,
        jsonFields: h.jsonFields ?? [],
        source: `${row.source}; ${[spec.name, ...spec.helpArgs(command)].join(' ')}`,
        helpAt: new Date(),
      },
    });
    await this.reindex(spec.name, command);
    return updated;
  }

  /** True the first time `key` is shown in this run; later it is returned as a pointer, not re-appended in full. */
  firstTimeInRun(run: string | undefined, key: string): boolean {
    if (!run) return true;
    const s = this.shown.get(run) ?? new Set<string>();
    this.shown.delete(run);
    this.shown.set(run, s); // most recently used last
    if (this.shown.size > 300) this.shown.delete(this.shown.keys().next().value!);
    if (s.has(key)) return false;
    s.add(key);
    return true;
  }

  async programRows() {
    return this.prisma.cliProgram.findMany({ include: { _count: { select: { commands: true } } } });
  }
}

function mergeFlags(a: FlagDoc[], b: FlagDoc[]): FlagDoc[] {
  const m = new Map<string, FlagDoc>();
  for (const f of [...a, ...b]) m.set(f.long, { ...m.get(f.long), ...f });
  return [...m.values()];
}
