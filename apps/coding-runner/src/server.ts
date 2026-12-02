import { createServer, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  REPO_RE,
  TASK_BRANCH_RE,
  type CodingRepo,
  type CodingStreamEvent,
  type CodingTurnRequest,
} from '@alfred/contracts';
import type { Logger } from '@alfred/observability';
import { runTurn, type QueryFn } from './claude.js';
import { WorkspaceError, type Workspaces } from './workspace.js';

export interface CodingRunnerOptions {
  token: string;
  workspaces: Workspaces;
  query: QueryFn;
  /** Environment of the Claude Code process: its credential and nothing of this process's own. */
  claudeEnv: Record<string, string | undefined>;
  /** CLAUDE_CONFIG_DIR: where sessions are kept (inside the workspace volume, so they survive restarts). */
  sessionsRoot: string;
  model?: string;
  concurrency: number;
  workspaceDays: number;
  log: Logger;
  /** Repositories the read-only token can see; absent without CODING_GITHUB_READ_TOKEN. */
  listRepos?: () => Promise<CodingRepo[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BODY = 64 * 1024;

/**
 * Private endpoint that runs Claude Code turns in per-task git worktrees. One turn streams NDJSON events; when the
 * caller disconnects (its worker stopped, or the task was cancelled) Claude is stopped too, so nothing works unseen.
 */
export function createCodingRunnerServer(o: CodingRunnerOptions): Server {
  let running = 0;
  const want = Buffer.from(`Bearer ${o.token}`);
  const authorized = (h: string | undefined) => {
    const got = Buffer.from(h ?? '');
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  async function turn(req: CodingTurnRequest, res: ServerResponse) {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const emit = (e: CodingStreamEvent) =>
      void (res.writableEnded || res.write(`${JSON.stringify(e)}\n`));
    const started = Date.now();
    try {
      await o.workspaces.checkDisk();
      await o.workspaces
        .cleanup(o.workspaceDays, req.taskId, o.sessionsRoot)
        .catch((e) => o.log.warn({ err: String(e) }, 'workspace cleanup failed'));
      if (req.sessionId && !(await o.workspaces.meta(req.taskId)))
        throw new WorkspaceError('repo', 'this task’s workspace was cleaned up; start a new task');
      const ws = await o.workspaces.prepare(req.taskId, req.repo, req.base, req.branch);
      emit({ type: 'workspace', base: ws.base, baseSha: ws.baseSha, branch: ws.branch });
      const out = await runTurn(
        o.query,
        {
          cwd: ws.dir,
          repo: req.repo,
          branch: req.branch,
          prompt: req.prompt,
          sessionId: req.sessionId,
          budgetUsd: req.budgetUsd,
          maxTurns: req.maxTurns,
          model: o.model,
          env: o.claudeEnv,
          signal: abort.signal,
        },
        emit,
      );
      const headSha = await o.workspaces.commit(
        ws.dir,
        out.report?.summary.split('\n')[0] ?? 'Changes by Claude',
      );
      const d = await o.workspaces.diff(ws.dir, ws.baseSha);
      emit({
        type: 'result',
        ...out,
        diffStat: d.stat,
        diff: d.diff,
        diffTruncated: d.truncated,
        headSha,
        outputs: await o.workspaces.outputs(ws.dir),
      });
      // Never the prompt, the diff or Claude's text: repository content and instructions stay out of logs.
      o.log.info(
        {
          taskId: req.taskId,
          outcome: out.outcome,
          errorKind: out.errorKind,
          turns: out.usage.turns,
          costUsd: out.usage.costUsd,
          files: d.stat.files,
          durationMs: Date.now() - started,
          rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        },
        'coding turn',
      );
    } catch (e) {
      if (abort.signal.aborted) {
        o.log.info({ taskId: req.taskId }, 'coding turn stopped: caller went away');
        return;
      }
      if (e instanceof WorkspaceError) emit({ type: 'error', code: e.code, message: e.message });
      else {
        o.log.error(
          { taskId: req.taskId, err: e instanceof Error ? e.message : 'unknown' },
          'coding turn failed',
        );
        emit({
          type: 'error',
          code: 'internal',
          message: e instanceof Error ? e.message.slice(0, 300) : 'the coding runner failed',
        });
      }
    } finally {
      res.end();
    }
  }

  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return void res.writeHead(200).end('ok');
    if (!authorized(req.headers.authorization)) return json(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/v1/repos') {
      if (!o.listRepos)
        return json(res, 200, {
          repos: [],
          note: 'no CODING_GITHUB_READ_TOKEN on the coding runner: repositories cannot be listed, and only public ones can be cloned',
        });
      o.listRepos().then(
        (repos) => json(res, 200, { repos }),
        (e) => json(res, 502, { error: e instanceof Error ? e.message : 'GitHub did not answer' }),
      );
      return;
    }
    const url = new URL(req.url ?? '/', 'http://runner');
    if (req.method === 'GET' && url.pathname === '/v1/check') {
      const repo = url.searchParams.get('repo') ?? '';
      const base = url.searchParams.get('base') ?? undefined;
      if (!REPO_RE.test(repo) || (base && !/^[\w./-]{1,200}$/.test(base)))
        return json(res, 400, { error: 'bad_request' });
      o.workspaces.check(repo, base).then(
        (c) => json(res, 200, c),
        (e) => {
          o.log.warn(
            { err: e instanceof Error ? e.message : 'unknown' },
            'repository check failed',
          );
          json(res, 502, { error: 'the repository host did not answer' });
        },
      );
      return;
    }
    const file = /^\/v1\/tasks\/([0-9a-f-]{36})\/file$/.exec(url.pathname);
    if (req.method === 'GET' && file?.[1] && UUID.test(file[1])) {
      o.workspaces.file(file[1], url.searchParams.get('path') ?? '').then(
        (f) =>
          res
            .writeHead(200, {
              'content-type': 'application/octet-stream',
              'x-alfred-path': encodeURIComponent(f.path),
            })
            .end(f.data),
        (e) =>
          json(res, e instanceof WorkspaceError ? 409 : 500, {
            error: e instanceof WorkspaceError ? e.message : 'internal_error',
          }),
      );
      return;
    }
    const changes = /^\/v1\/tasks\/([0-9a-f-]{36})\/changes$/.exec(req.url ?? '');
    if (req.method === 'GET' && changes?.[1] && UUID.test(changes[1])) {
      o.workspaces.changes(changes[1]).then(
        (c) => json(res, 200, c),
        (e) =>
          json(res, e instanceof WorkspaceError ? 409 : 500, {
            error: e instanceof WorkspaceError ? e.message : 'internal_error',
          }),
      );
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/turn')
      return json(res, 404, { error: 'not_found' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      let body: CodingTurnRequest;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CodingTurnRequest;
      } catch {
        return json(res, 400, { error: 'bad_json' });
      }
      // Re-checked here: this is the process that executes, whatever the caller validated.
      const ok =
        UUID.test(String(body.taskId)) &&
        (body.repo === null || REPO_RE.test(String(body.repo))) &&
        TASK_BRANCH_RE.test(String(body.branch)) &&
        (body.base == null || /^[\w./-]{1,200}$/.test(String(body.base))) &&
        typeof body.prompt === 'string' &&
        body.prompt.length > 0 &&
        body.prompt.length <= 20_000 &&
        Number(body.budgetUsd) > 0 &&
        Number(body.maxTurns) >= 1;
      if (!ok) return json(res, 400, { error: 'bad_request' });
      if (running >= o.concurrency) return json(res, 429, { error: 'busy' });
      running++;
      void turn(
        {
          ...body,
          budgetUsd: Math.min(Number(body.budgetUsd), 50),
          maxTurns: Math.min(Number(body.maxTurns), 500),
        },
        res,
      ).finally(() => running--);
    });
  });
}
