import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodingStreamEvent, CodingTurnRequest } from '@alfred/contracts';
import { HttpCodingRunner } from '@alfred/integrations/coding';
import { createLogger } from '@alfred/observability';
import {
  fakeOrigin,
  scriptedQuery,
  type ScriptedTurn,
  type SeenCall,
} from '../../../tests/helpers/fake-claude.js';
import { createCodingRunnerServer } from './server.js';
import { Workspaces } from './workspace.js';

const TOKEN = 'c'.repeat(40);
const log = createLogger({ service: 't', level: 'silent' });
const TASK = '0b6f4c1e-8f7a-4c55-9d1e-2f3a4b5c6d7e';

async function start(turns: ScriptedTurn[], o: { concurrency?: number } = {}) {
  const origin = fakeOrigin();
  const root = mkdtempSync(join(tmpdir(), 'coding-'));
  const seen: SeenCall[] = [];
  const server = createCodingRunnerServer({
    token: TOKEN,
    workspaces: new Workspaces({ root, remote: () => origin.bare, maxDiskMb: 100_000 }),
    query: scriptedQuery(turns, seen),
    claudeEnv: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-test' },
    sessionsRoot: join(root, 'claude'),
    concurrency: o.concurrency ?? 1,
    workspaceDays: 7,
    log,
    listRepos: async () => [
      { repo: 'me/demo', private: true, defaultBranch: 'main', description: '', pushedAt: null },
    ],
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new HttpCodingRunner(url, TOKEN);
  const turn = async (
    req: Partial<CodingTurnRequest> = {},
    signal = new AbortController().signal,
  ) => {
    const out: CodingStreamEvent[] = [];
    for await (const e of client.turn(
      {
        taskId: TASK,
        repo: 'me/demo',
        branch: 'claude/demo-0b6f4c1e',
        prompt: 'add a feature',
        budgetUsd: 1,
        maxTurns: 20,
        ...req,
      },
      signal,
    ))
      out.push(e);
    return out;
  };
  servers.push(server);
  return { url, client, turn, seen, root, origin };
}
const servers: Array<ReturnType<typeof createCodingRunnerServer>> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe('coding runner (real git, scripted Claude)', () => {
  it('runs a turn in its own worktree: streams progress, commits, reports the diff and the commands that really ran', async () => {
    const { turn, seen, root, origin } = await start([
      {
        write: { 'src/feature.ts': 'export const feature = true;\n' },
        commands: [
          ['pnpm test', false],
          ['pnpm test', true],
        ],
        report: {
          summary: 'Added the feature.\nDetails…',
          tests: [{ command: 'pnpm test', passed: true }],
          remainingIssues: [],
        },
      },
    ]);
    const ev = await turn();
    expect(ev.map((e) => e.type)).toEqual([
      'workspace',
      'session',
      'progress',
      'progress',
      'progress',
      'result',
    ]);
    expect(ev[0]).toMatchObject({
      base: 'main',
      baseSha: origin.sha,
      branch: 'claude/demo-0b6f4c1e',
    });
    const r = ev.at(-1) as Extract<CodingStreamEvent, { type: 'result' }>;
    expect(r).toMatchObject({
      outcome: 'success',
      sessionId: 'session-1',
      commands: [
        { command: 'pnpm test', ok: false },
        { command: 'pnpm test', ok: true },
      ],
      diffStat: { files: 1, insertions: 1, deletions: 0, list: [{ path: 'src/feature.ts' }] },
      usage: { costUsd: 0.25, inputTokens: 1500, outputTokens: 300, turns: 7 },
    });
    expect(r.diff).toContain('+export const feature = true;');
    expect(r.headSha).toMatch(/^[0-9a-f]{40}$/);
    // committed on the task branch, in the task's own directory; the origin is untouched
    const dir = join(root, 'tasks', TASK);
    expect(
      execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf8' }).trim(),
    ).toBe('Added the feature.');
    expect(
      execFileSync('git', ['rev-parse', 'main'], { cwd: origin.bare, encoding: 'utf8' }).trim(),
    ).toBe(origin.sha);
    // what Claude Code was started with
    const o = seen[0]!.options;
    expect(o).toMatchObject({
      cwd: dir,
      permissionMode: 'acceptEdits',
      settingSources: ['project'],
      maxTurns: 20,
      maxBudgetUsd: 1,
      persistSession: true,
      env: { ANTHROPIC_API_KEY: 'sk-test' },
    });
    expect(o.resume).toBeUndefined();
    expect(o.disallowedTools).toContain('Bash(git push:*)');
    expect(
      await o.canUseTool!('mcp__x__y', {}, { signal: new AbortController().signal } as never),
    ).toMatchObject({
      behavior: 'deny',
    });
    expect(Object.keys(o.env!)).not.toContain('CODING_RUNNER_TOKEN');
  });

  it('a follow-up resumes the same session and worktree; changes() returns every file for publishing', async () => {
    const { turn, seen, client, origin } = await start([
      {
        write: { 'src/a.ts': 'a\n' },
        report: { summary: 'first', tests: [], remainingIssues: [] },
      },
      {
        write: { 'src/a.ts': 'b\n', 'bin/run.sh': '#!/bin/sh\n' },
        report: { summary: 'second', tests: [], remainingIssues: ['docs'] },
      },
    ]);
    await turn();
    const ev = await turn({ sessionId: 'session-1', prompt: 'use Redis instead' });
    expect(seen[1]).toMatchObject({
      prompt: 'use Redis instead',
      options: { resume: 'session-1' },
    });
    const r = ev.at(-1) as Extract<CodingStreamEvent, { type: 'result' }>;
    expect(r.diffStat.files).toBe(2);
    const ch = await client.changes(TASK);
    expect(ch).toMatchObject({ base: 'main', baseSha: origin.sha, headSha: r.headSha });
    const a = ch.changes.find((c) => c.path === 'src/a.ts') as { content: string; mode: string };
    expect(Buffer.from(a.content, 'base64').toString()).toBe('b\n');
    expect(a.mode).toBe('100644');
  });

  it('stops Claude when the caller goes away (worker stopped or task cancelled)', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { turn, seen } = await start([
      { hold, report: { summary: 'x', tests: [], remainingIssues: [] } },
    ]);
    const ac = new AbortController();
    const done = turn({}, ac.signal);
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    expect(await done).toEqual(expect.any(Array));
    await new Promise((r) => setTimeout(r, 100));
    expect(seen[0]!.options.abortController!.signal.aborted).toBe(true);
    release();
  });

  it('lists the repositories its read-only token can see', async () => {
    const { client } = await start([]);
    expect(await client.repos()).toEqual({
      repos: [
        { repo: 'me/demo', private: true, defaultBranch: 'main', description: '', pushedAt: null },
      ],
    });
  });

  it('one turn at a time; refuses bad input, wrong token, a resumed session without a workspace', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { turn, url } = await start([
      { hold, report: { summary: 'x', tests: [], remainingIssues: [] } },
    ]);
    const first = turn();
    await new Promise((r) => setTimeout(r, 300));
    expect(await turn({ taskId: '1b6f4c1e-8f7a-4c55-9d1e-2f3a4b5c6d7e' })).toEqual([
      { type: 'error', code: 'busy', message: 'the coding runner is busy' },
    ]);
    release();
    await first;
    const post = (body: unknown, token = TOKEN) =>
      fetch(`${url}/v1/turn`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    expect(
      (
        await post({
          taskId: TASK,
          repo: 'me/demo',
          branch: 'main',
          prompt: 'x',
          budgetUsd: 1,
          maxTurns: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          taskId: TASK,
          repo: '../etc',
          branch: 'claude/x',
          prompt: 'x',
          budgetUsd: 1,
          maxTurns: 1,
        })
      ).status,
    ).toBe(400);
    expect((await post({}, 'nope')).status).toBe(401);
    const other = '2b6f4c1e-8f7a-4c55-9d1e-2f3a4b5c6d7e';
    expect(await turn({ taskId: other, sessionId: 'old' })).toEqual([
      expect.objectContaining({
        type: 'error',
        code: 'repo',
        message: expect.stringMatching(/cleaned up/),
      }),
    ]);
  });

  it('reports limits and sign-in failures as outcomes, not as success', async () => {
    const { turn } = await start([
      { subtype: 'error_max_budget_usd', write: { 'x.ts': '1\n' } },
      { isError: true, assistantError: 'authentication_failed' },
    ]);
    const a = (await turn()).at(-1) as Extract<CodingStreamEvent, { type: 'result' }>;
    expect(a).toMatchObject({
      outcome: 'max_budget',
      error: 'stopped at the per-turn budget ($1)',
      errorKind: null,
    });
    expect(a.diffStat.files).toBe(1); // the work so far is kept
    const b = (await turn({ sessionId: 'session-1' })).at(-1);
    expect(b).toMatchObject({ outcome: 'error', errorKind: 'auth' });
  });

  it('cleans up worktrees untouched for longer than the retention, never the current one', async () => {
    const { turn, root } = await start([
      { write: { 'a.ts': '1\n' }, report: { summary: 'x', tests: [], remainingIssues: [] } },
    ]);
    await turn();
    const ws = new Workspaces({ root, remote: () => '', maxDiskMb: 1e6 });
    expect(await ws.cleanup(7, 'none', join(root, 'claude'))).toBe(0);
    utimesSync(join(root, 'tasks', TASK), new Date('2000-01-01'), new Date('2000-01-01'));
    expect(await ws.cleanup(7, TASK, join(root, 'claude'))).toBe(0);
    expect(await ws.cleanup(7, 'none', join(root, 'claude'))).toBe(1);
    expect(existsSync(join(root, 'tasks', TASK))).toBe(false);
  });

  it('a scratch task (no repository) works in its own git directory; finished files are listed, never committed', async () => {
    const { turn, root, client } = await start([
      {
        write: {
          'build.py': 'print(1)\n',
          '.alfred-out/report.md': '# Report\n',
          '.alfred-out/data/table.csv': 'a,b\n1,2\n',
          'node_modules/dep/index.js': 'x',
        },
        report: { summary: 'Wrote the report.', tests: [], remainingIssues: [] },
      },
    ]);
    const ev = await turn({ repo: null });
    expect(ev[0]).toMatchObject({
      type: 'workspace',
      base: 'main',
      branch: 'claude/demo-0b6f4c1e',
    });
    const r = ev.at(-1) as Extract<CodingStreamEvent, { type: 'result' }>;
    expect(r.outcome).toBe('success');
    // only the source file is part of the work; the owner's files and installed packages are not committed
    expect(r.diffStat.list.map((f) => f.path)).toEqual(['build.py']);
    expect(r.outputs).toEqual([
      { path: '.alfred-out/data/table.csv', sizeBytes: 8 },
      { path: '.alfred-out/report.md', sizeBytes: 9 },
    ]);
    const dir = join(root, 'tasks', TASK);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })).toBe('');
    // the files can be fetched for the owner
    const f = await client.file(TASK, '.alfred-out/report.md');
    expect(f.path).toBe('.alfred-out/report.md');
    expect(Buffer.from(f.data).toString()).toBe('# Report\n');
    // a repository task keeps its output out of the diff as well
    const other = '1b6f4c1e-8f7a-4c55-9d1e-2f3a4b5c6d7e';
    const t2 = await start([{ write: { 'a.txt': 'a', '.alfred-out/x.pdf': 'x' } }]);
    const e2 = await t2.turn({ taskId: other, branch: 'claude/other-1b6f4c1e' });
    const r2 = e2.at(-1) as Extract<CodingStreamEvent, { type: 'result' }>;
    expect(r2.diffStat.list.map((x) => x.path)).toEqual(['a.txt']);
    expect(r2.outputs).toEqual([{ path: '.alfred-out/x.pdf', sizeBytes: 1 }]);
    const ch = await t2.client.changes(other);
    expect(ch.changes.map((c) => c.path)).toEqual(['a.txt']);
  });

  it('hands out only files of the task: no traversal, absolute paths, git internals or links out', async () => {
    const { turn, root, client } = await start([{ write: { '.alfred-out/ok.txt': 'ok' } }]);
    await turn({ repo: null });
    const dir = join(root, 'tasks', TASK);
    writeFileSync(join(root, 'secret.txt'), 'secret');
    symlinkSync(join(root, 'secret.txt'), join(dir, 'link.txt'));
    symlinkSync(root, join(dir, 'linkdir'));
    for (const bad of [
      '../../secret.txt',
      join(root, 'secret.txt'),
      '.git/config',
      'link.txt',
      'linkdir/secret.txt',
      '.alfred-out',
      'missing.txt',
      '',
    ])
      await expect(client.file(TASK, bad), bad).rejects.toThrow();
    expect(Buffer.from((await client.file(TASK, '.alfred-out/ok.txt')).data).toString()).toBe('ok');
    expect(readFileSync(join(root, 'secret.txt'), 'utf8')).toBe('secret');
    // an unknown task has no files
    await expect(client.file('2b6f4c1e-8f7a-4c55-9d1e-2f3a4b5c6d7e', 'a')).rejects.toThrow(
      /no workspace/,
    );
  });
});
