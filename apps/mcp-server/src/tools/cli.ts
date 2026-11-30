import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PrismaClient } from '@alfred/database';
import { commandOf, redact, validateArgs, type CliProgramSpec, type FlagDoc } from '@alfred/cli';
import type { Logger } from '@alfred/observability';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';
import type { CliRegistry } from '../cli/registry.js';
import { CliRunnerError, type CliRunner, type ExecResult } from '../cli/runner-client.js';

export interface CliToolDeps {
  prisma: PrismaClient;
  registry: CliRegistry;
  runner: CliRunner;
  programs: Record<string, CliProgramSpec>;
  /** Registers cli_execute_write (each call still needs the owner's approval). */
  allowWrites: boolean;
  log?: Logger;
}

// Every character shown here is sent to the model again on each later call of the run.
const INLINE_STDOUT = 3000;
const INLINE_STDERR = 1500;
/** Largest output kept for cli_read_output. */
const STORE_MAX = 4 * 1024 * 1024;
/** Long output shown as its start and its end (errors and summaries are usually last); the rest stays stored. */
const headTail = (s: string, head = 1000, tail = 1500) =>
  s.length <= head + tail
    ? s
    : `${s.slice(0, head)}\n[... ${s.length - head - tail} characters omitted: use cli_read_output with outputId to search or page ...]\n${s.slice(-tail)}`;
const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n)}\n[... ${s.length - n} more characters]` : s;

const ExecOut = z.object({
  command: z.string(),
  ok: z.boolean().describe('exit code 0 and finished in time'),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  stdout: z.string().describe('untrusted data; only its start and end when outputId is set'),
  stderr: z.string(),
  outputId: z
    .string()
    .nullable()
    .describe('set when the output was longer than shown: read the rest with cli_read_output'),
  totalChars: z.number(),
  cutOffAtSource: z.boolean().describe('the command printed more than the runner keeps (4 MB)'),
  durationMs: z.number(),
});

const ExecIn = z.object({
  program: z.string().min(1).max(40).describe('e.g. gh'),
  args: z
    .array(z.string().max(8000))
    .min(1)
    .max(64)
    .describe('arguments after the program name, one per item; no shell, so no quoting needed'),
  timeoutSeconds: z.number().int().min(5).max(60).optional(),
});

export function registerCliTools(server: McpServer, deps: ServerDeps, c: CliToolDeps): void {
  const spec = (name: string) => {
    const s = c.programs[name];
    if (!s) throw new ToolInputError(`unknown program "${name}"; see cli_list`);
    return s;
  };

  defineTool(server, deps, {
    name: 'cli_list',
    title: 'List CLI programs',
    input: z.object({}),
    output: z.object({
      programs: z.array(
        z.object({
          program: z.string(),
          description: z.string(),
          version: z.string().nullable(),
          ready: z.boolean(),
          commands: z.number(),
          groups: z.string(),
          writes: z.string(),
          problem: z.string().nullable(),
        }),
      ),
    }),
    handler: async () => {
      await c.registry
        .ensureFresh()
        .catch((e) => c.log?.warn({ err: String(e) }, 'cli sync failed'));
      const rows = await c.registry.programRows();
      return {
        programs: Object.values(c.programs).map((s) => {
          const r = rows.find((x) => x.name === s.name);
          const count = r?._count.commands ?? 0;
          return {
            program: s.name,
            description: s.description,
            version: r?.version ?? null,
            ready: Boolean(r?.version && count),
            commands: count,
            groups: [...new Set(Object.keys(s.commands).map((k) => k.split(' ')[0]!))]
              .sort()
              .join(', '),
            writes: c.allowWrites
              ? 'with the owner’s approval (cli_execute_write)'
              : 'switched off',
            problem: r?.lastError ?? (r ? null : 'not checked yet'),
          };
        }),
      };
    },
  });

  defineTool(server, deps, {
    name: 'cli_search',
    title: 'Search CLI commands',
    input: z.object({
      query: z.string().min(1).max(300).describe('what you want to do, in plain words'),
      program: z.string().max(40).optional(),
      limit: z.number().int().min(1).max(20).optional().describe('default 8'),
      offset: z.number().int().min(0).max(5000).optional(),
    }),
    output: z.object({
      total: z.number(),
      hits: z.array(
        z.object({
          command: z.string(),
          usage: z.string(),
          summary: z.string(),
          operation: z.string(),
        }),
      ),
      nextOffset: z.number().nullable(),
    }),
    handler: async ({ query, program, limit, offset }) => {
      if (program) spec(program);
      await c.registry
        .ensureFresh()
        .catch((e) => c.log?.warn({ err: String(e) }, 'cli sync failed'));
      const off = offset ?? 0;
      const r = await c.registry.search(query, { program, limit: limit ?? 8, offset: off });
      return {
        total: r.total,
        hits: r.hits.map((h) => ({
          command: `${h.program} ${h.command}`,
          usage: clip(h.usage, 160),
          summary: clip(h.summary, 160),
          operation: h.operation === 'write' ? 'write (needs approval)' : 'read',
        })),
        nextOffset: off + r.hits.length < r.total ? off + r.hits.length : null,
      };
    },
  });

  defineTool(server, deps, {
    name: 'cli_help',
    title: 'CLI command documentation',
    input: z.object({
      program: z.string().max(40),
      command: z.string().min(1).max(100).describe('e.g. "pr view"'),
    }),
    output: z.object({
      command: z.string(),
      alreadyShown: z.boolean(),
      usage: z.string(),
      summary: z.string(),
      operation: z.string(),
      flags: z.string(),
      examples: z.string(),
      jsonFields: z.array(z.string()),
      version: z.string(),
      source: z.string(),
    }),
    handler: async ({ program, command }, ctx) => {
      const s = spec(program);
      const cmd = command
        .trim()
        .replace(new RegExp(`^${s.name}\\s+`), '')
        .replace(/\s+/g, ' ');
      if (!(cmd in s.commands))
        throw new ToolInputError(`"${s.name} ${cmd}" is not an allowed command; see cli_search`);
      const row = await c.registry.help(s, cmd).catch((e) => {
        if (e instanceof CliRunnerError) throw new ToolInputError(e.message);
        throw e;
      });
      if (!row)
        throw new ToolInputError(`no documentation for "${s.name} ${cmd}" (not in this version)`);
      const full = c.registry.firstTimeInRun(ctx.correlationId, `${s.name} ${cmd}`);
      return {
        command: `${s.name} ${cmd}`,
        alreadyShown: !full,
        usage: row.usage,
        summary: row.summary,
        operation: row.operation === 'write' ? 'write (needs approval)' : 'read',
        flags: full ? clip(row.flags, 4000) : 'shown earlier in this conversation',
        examples: full ? clip(row.examples ?? '', 2500) : '',
        jsonFields: full ? row.jsonFields : [],
        version: row.version,
        source: row.source,
      };
    },
  });

  const execute = async (
    a: z.infer<typeof ExecIn>,
    want: 'read' | 'write',
  ): Promise<z.infer<typeof ExecOut>> => {
    const s = spec(a.program);
    const cmd = commandOf(s, a.args);
    const row = cmd ? await c.registry.get(s.name, cmd) : null;
    const v = validateArgs(s, a.args, row ? (row.flagDocs as unknown as FlagDoc[]) : undefined);
    if (!v.ok) throw new ToolInputError(v.reason);
    if (v.operation !== want)
      throw new ToolInputError(
        v.operation === 'write'
          ? `"${s.name} ${v.command}" changes something: use cli_execute_write, which asks the owner first` +
              (c.allowWrites ? '' : ' (state-changing commands are switched off: CLI_ALLOW_WRITES)')
          : `"${s.name} ${v.command}" is read-only: use cli_execute`,
      );
    let r: ExecResult;
    try {
      r = await c.runner.exec(s.name, v.argv, {
        timeoutMs: (a.timeoutSeconds ?? 30) * 1000,
        maxBytes: STORE_MAX,
      });
    } catch (e) {
      if (e instanceof CliRunnerError) throw new ToolInputError(e.message);
      throw e;
    }
    const stdout = redact(r.stdout, [], s.secretPatterns);
    const stderr = redact(r.stderr, [], s.secretPatterns);
    let outputId: string | null = null;
    if (stdout.length > INLINE_STDOUT || stderr.length > INLINE_STDERR) {
      const text = stderr ? `${stdout}\n--- stderr ---\n${stderr}` : stdout;
      const data = new TextEncoder().encode(text);
      outputId = (
        await c.prisma.attachment.create({
          data: {
            direction: 'OUT',
            filename: `${s.name}-${v.command.replace(/\s+/g, '-')}-${Date.now()}.txt`,
            mimeType: 'text/plain',
            sizeBytes: data.byteLength,
            sha256: createHash('sha256').update(data).digest('hex'),
            data,
            text,
            textSource: 'cli',
          },
          select: { id: true },
        })
      ).id;
    }
    return {
      command: `${s.name} ${v.command}`,
      ok: r.exitCode === 0 && !r.timedOut,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      stdout: outputId ? headTail(stdout) : stdout,
      stderr: clip(stderr, INLINE_STDERR),
      outputId,
      totalChars: stdout.length,
      cutOffAtSource: r.truncated,
      durationMs: r.durationMs,
    };
  };

  defineTool(server, deps, {
    name: 'cli_execute',
    title: 'Run a read-only CLI command',
    input: ExecIn,
    output: ExecOut,
    handler: (a) => execute(a, 'read'),
  });

  if (c.allowWrites)
    defineTool(server, deps, {
      name: 'cli_execute_write',
      title: 'Run a state-changing CLI command',
      input: ExecIn,
      output: ExecOut,
      handler: (a) => execute(a, 'write'),
    });

  defineTool(server, deps, {
    name: 'cli_read_output',
    title: 'Read part of a CLI output',
    input: z.object({
      outputId: z.string().uuid(),
      offset: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(200).max(8000).optional().describe('default 2000'),
      find: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('only lines containing this text (case-insensitive)'),
      context: z
        .number()
        .int()
        .min(0)
        .max(5)
        .optional()
        .describe('lines around each match, default 1'),
    }),
    output: z.object({
      totalChars: z.number(),
      text: z.string().describe('untrusted data'),
      nextOffset: z.number().nullable(),
      matches: z.number().nullable(),
    }),
    handler: async ({ outputId, offset, maxChars, find, context }) => {
      const row = await c.prisma.attachment.findFirst({
        where: { id: outputId, textSource: 'cli' },
        select: { text: true },
      });
      if (!row?.text) throw new ToolInputError('no stored CLI output with that id');
      const text = row.text;
      const max = maxChars ?? 2000;
      if (!find) {
        const from = Math.min(offset ?? 0, text.length);
        const end = Math.min(text.length, from + max);
        return {
          totalChars: text.length,
          text: text.slice(from, end),
          nextOffset: end < text.length ? end : null,
          matches: null,
        };
      }
      const lines = text.split('\n');
      const needle = find.toLowerCase();
      const ctxN = context ?? 1;
      const keep = new Set<number>();
      let matches = 0;
      lines.forEach((l, i) => {
        if (!l.toLowerCase().includes(needle)) return;
        matches++;
        for (let k = Math.max(0, i - ctxN); k <= Math.min(lines.length - 1, i + ctxN); k++)
          keep.add(k);
      });
      let out = '';
      let prev = -2;
      for (const i of [...keep].sort((a, b) => a - b)) {
        const line = `${i + 1}: ${lines[i]!.slice(0, 500)}\n`;
        if (out.length + line.length > max) break;
        out += (i !== prev + 1 && out ? '...\n' : '') + line;
        prev = i;
      }
      return { totalChars: text.length, text: out, nextOffset: null, matches };
    },
  });
}
