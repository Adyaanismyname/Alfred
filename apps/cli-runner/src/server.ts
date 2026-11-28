import { createServer, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Limiter, PROGRAMS, runProgram, validateArgs, type CliProgramSpec } from '@alfred/cli';
import type { Logger } from '@alfred/observability';

export interface RunnerOptions {
  token: string;
  /** Credentials by env name (GH_TOKEN...). Each program receives only its own. */
  credentials: Record<string, string | undefined>;
  allowWrites: boolean;
  concurrency: number;
  log: Logger;
  programs?: Record<string, CliProgramSpec>;
  /** Tests only: stand-in binaries by program name. */
  binaries?: Record<string, string>;
}

const MAX_BODY = 256 * 1024;
const MAX_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 8 * 1024 * 1024;

/**
 * Private HTTP endpoint that runs allowed CLI commands. It re-validates every request with the program spec (mcp-server
 * already did, with documentation): defense in depth, because this is the only process that holds the credentials.
 */
export function createRunnerServer(o: RunnerOptions): Server {
  const programs = o.programs ?? PROGRAMS;
  const limiter = new Limiter(o.concurrency, 8);
  const want = Buffer.from(`Bearer ${o.token}`);
  const authorized = (h: string | undefined) => {
    const got = Buffer.from(h ?? '');
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const run = (spec: CliProgramSpec, argv: string[], timeoutMs: number, maxBytes: number) =>
    limiter.run(() =>
      runProgram(spec, argv, {
        timeoutMs,
        maxBytes,
        credentials: o.credentials,
        binary: o.binaries?.[spec.name],
      }),
    );

  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return void res.writeHead(200).end('ok');
    if (!authorized(req.headers.authorization)) return json(res, 401, { error: 'unauthorized' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      void (async () => {
        try {
          if (req.method === 'GET' && req.url === '/v1/programs') {
            const out = [];
            for (const spec of Object.values(programs)) {
              const r = await run(spec, spec.versionArgs, 10_000, 64 * 1024).catch(() => null);
              out.push({
                name: spec.name,
                version: r && r.exitCode === 0 ? spec.parseVersion(r.stdout) : null,
                credential: spec.credentialEnv.every((k) => Boolean(o.credentials[k])),
                writes: o.allowWrites,
              });
            }
            return json(res, 200, { programs: out });
          }
          if (req.method !== 'POST' || (req.url !== '/v1/exec' && req.url !== '/v1/docs'))
            return json(res, 404, { error: 'not_found' });
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            program?: string;
            args?: unknown;
            command?: string;
            timeoutMs?: number;
            maxBytes?: number;
          };
          const spec = programs[body.program ?? ''];
          if (!spec) return json(res, 400, { error: 'unknown_program' });
          const timeoutMs = Math.min(
            MAX_TIMEOUT_MS,
            Math.max(1000, Number(body.timeoutMs) || 30_000),
          );
          const maxBytes = Math.min(
            MAX_OUTPUT,
            Math.max(1024, Number(body.maxBytes) || 1024 * 1024),
          );

          // Documentation: the program's full reference, or one allowed command's --help. Nothing else.
          if (req.url === '/v1/docs') {
            let argv = spec.referenceArgs;
            if (body.command) {
              if (!(body.command in spec.commands))
                return json(res, 400, { error: 'unknown_command' });
              argv = spec.helpArgs(body.command);
            }
            return json(res, 200, await run(spec, argv, timeoutMs, MAX_OUTPUT));
          }

          const v = validateArgs(spec, body.args as string[]);
          if (!v.ok) return json(res, 400, { error: 'refused', reason: v.reason });
          if (v.operation === 'write' && !o.allowWrites)
            return json(res, 403, { error: 'writes_disabled' });
          const r = await run(spec, v.argv, timeoutMs, maxBytes);
          // Never the arguments: they can hold message bodies.
          o.log.info(
            {
              program: spec.name,
              command: v.command,
              operation: v.operation,
              exitCode: r.exitCode,
              timedOut: r.timedOut,
              truncated: r.truncated,
              durationMs: r.durationMs,
            },
            'cli run',
          );
          return json(res, 200, { ...r, command: v.command, operation: v.operation });
        } catch (e) {
          if (e instanceof Error && e.message === 'busy') return json(res, 429, { error: 'busy' });
          if (e instanceof SyntaxError) return json(res, 400, { error: 'bad_json' });
          o.log.error({ err: e instanceof Error ? e.message : 'unknown' }, 'cli runner failed');
          return json(res, 500, { error: 'internal_error' });
        }
      })();
    });
  });
}
