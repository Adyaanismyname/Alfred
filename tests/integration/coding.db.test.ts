import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PostgresNonceStore, type PrismaClient } from '@alfred/database';
import { NotificationService } from '@alfred/integrations';
import { GitHubRepos, HttpCodingRunner } from '@alfred/integrations/coding';
import { McpToolClient } from '@alfred/mcp-client';
import { createLogger } from '@alfred/observability';
import { accountFor, defaultRegistry, issueGrant } from '@alfred/permissions';
import { CODING_TASK, TaskRunner, TaskService } from '@alfred/task-engine';
import { describeApproval } from '@alfred/whatsapp';
import { createCodingHandler } from '../../apps/agent-worker/src/coding.js';
import { createCodingRunnerServer } from '../../apps/coding-runner/src/server.js';
import { Workspaces } from '../../apps/coding-runner/src/workspace.js';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';
import {
  fakeOrigin,
  scriptedQuery,
  type ScriptedTurn,
  type SeenCall,
} from '../helpers/fake-claude.js';

const SECRET = 's'.repeat(40);
const TOKEN = 'm'.repeat(40);
const RUNNER_TOKEN = 'r'.repeat(40);
const log = createLogger({ service: 't', level: 'silent' });
const report = (summary: string, tests: Array<{ command: string; passed: boolean }> = []) => ({
  summary,
  tests,
  remainingIssues: [] as string[],
});

/** GitHub's Git data + pulls API, in memory: enough to see exactly what a publish wrote. */
class FakeGitHub {
  refs = new Map<string, string>();
  commits = new Map<string, { tree: string; parents: string[] }>();
  pulls: Array<{
    number: number;
    head: string;
    base: string;
    title: string;
    body: string;
    sha: string;
  }> = [];
  calls: string[] = [];
  constructor(baseSha: string) {
    this.commits.set(baseSha, { tree: 'tree-base', parents: [] });
  }
  fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const m = init?.method ?? 'GET';
    const p = u.pathname.replace('/repos/me/demo', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    this.calls.push(`${m} ${p}`);
    const ok = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
    const sha = (x: unknown) => createHash('sha1').update(JSON.stringify(x)).digest('hex');
    if (m === 'GET' && p.startsWith('/git/ref/heads/')) {
      const r = this.refs.get(p.slice('/git/ref/heads/'.length));
      return r ? ok({ object: { sha: r } }) : ok({ message: 'Not Found' }, 404);
    }
    if (m === 'GET' && p.startsWith('/git/commits/')) {
      const c = this.commits.get(p.slice('/git/commits/'.length));
      return c ? ok({ tree: { sha: c.tree } }) : ok({ message: 'Not Found' }, 404);
    }
    if (m === 'POST' && p === '/git/blobs') return ok({ sha: sha(body) }, 201);
    if (m === 'POST' && p === '/git/trees') return ok({ sha: sha(body) }, 201);
    if (m === 'POST' && p === '/git/commits') {
      const s = sha(body);
      this.commits.set(s, { tree: String(body.tree), parents: body.parents as string[] });
      return ok({ sha: s }, 201);
    }
    if (m === 'POST' && p === '/git/refs') {
      this.refs.set(String(body.ref).replace('refs/heads/', ''), String(body.sha));
      return ok({}, 201);
    }
    if (m === 'PATCH' && p.startsWith('/git/refs/heads/')) {
      this.refs.set(p.slice('/git/refs/heads/'.length), String(body.sha));
      return ok({});
    }
    if (m === 'GET' && p === '/pulls') {
      const head = u.searchParams.get('head')!.split(':')[1];
      return ok(
        this.pulls
          .filter((x) => x.head === head)
          .map((x) => ({
            number: x.number,
            html_url: `https://github.com/me/demo/pull/${x.number}`,
          })),
      );
    }
    if (m === 'POST' && p === '/pulls') {
      const n = this.pulls.length + 1;
      this.pulls.push({
        number: n,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
        body: String(body.body),
        sha: '',
      });
      return ok({ number: n, html_url: `https://github.com/me/demo/pull/${n}` }, 201);
    }
    const pr = /^\/pulls\/(\d+)$/.exec(p);
    if (m === 'GET' && pr) {
      const x = this.pulls[Number(pr[1]) - 1];
      if (!x) return ok({ message: 'Not Found' }, 404);
      return ok({
        state: 'open',
        html_url: `https://github.com/me/demo/pull/${x.number}`,
        head: { ref: x.head, sha: this.refs.get(x.head) },
        base: { ref: x.base },
        mergeable: true,
      });
    }
    return ok({ message: `unexpected ${m} ${p}` }, 500);
  }) as typeof fetch;
}

dbDescribe(
  'coding tasks end to end (real Postgres, MCP, runner and git; scripted Claude, fake GitHub)',
  () => {
    const prisma: PrismaClient = testPrisma();
    const tasks = new TaskService(prisma);
    let turns: ScriptedTurn[] = [];
    let seen: SeenCall[] = [];
    let origin: ReturnType<typeof fakeOrigin>;
    let github: FakeGitHub;
    let mcp: ReturnType<typeof createMcpHttpServer>;
    let runnerServer: ReturnType<typeof createCodingRunnerServer>;
    let client: McpToolClient;
    let worker: TaskRunner;
    const allowed = ['me/demo'];

    const call = (
      name: string,
      args: Record<string, unknown>,
      o: { grant?: unknown; key?: string } = {},
    ) =>
      client
        .callTool({
          name,
          args,
          correlationId: `run-${Math.random()}`,
          idempotencyKey: o.key ?? `k-${Math.random()}`,
          timeoutMs: 30_000,
          grant: o.grant as never,
        })
        .then((r) => ({
          isError: r.isError,
          // errors arrive as the server's JSON text: { error, message }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test assertions read deep result fields
          data: (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as Record<string, any>,
        }));
    const row = (id: string) => prisma.codingTask.findUniqueOrThrow({ where: { id } });
    /** Run the coding task's current turn the way the coding queue's worker does. */
    const work = async (id: string) => worker.process((await row(id)).currentTaskId!);
    const until = async (fn: () => Promise<boolean>, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('timed out waiting');
    };
    const grantFor = (args: Record<string, unknown>) =>
      issueGrant(SECRET, {
        tool: 'coding_create_pr',
        account: accountFor(defaultRegistry.require('coding_create_pr'), args),
        args,
        ttlMs: 60_000,
      });

    beforeAll(async () => {
      origin = fakeOrigin();
      const root = mkdtempSync(join(tmpdir(), 'coding-e2e-'));
      runnerServer = createCodingRunnerServer({
        token: RUNNER_TOKEN,
        workspaces: new Workspaces({ root, remote: () => origin.bare, maxDiskMb: 100_000 }),
        // each test sets `turns`; the runner reads them through this indirection
        query: ((p: never) => scriptedQuery(turns.splice(0, 1), seen)(p)) as never,
        claudeEnv: { PATH: process.env.PATH },
        sessionsRoot: join(root, 'claude'),
        concurrency: 1,
        workspaceDays: 7,
        log,
        listRepos: async () => [
          {
            repo: 'me/demo',
            private: false,
            defaultBranch: 'main',
            description: 'demo app',
            pushedAt: null,
          },
          {
            repo: 'me/portfolio',
            private: true,
            defaultBranch: 'main',
            description: 'my website',
            pushedAt: null,
          },
        ],
      });
      await new Promise<void>((r) => runnerServer.listen(0, '127.0.0.1', () => r()));
      const runner = new HttpCodingRunner(
        `http://127.0.0.1:${(runnerServer.address() as AddressInfo).port}`,
        RUNNER_TOKEN,
      );
      github = new FakeGitHub(origin.sha);
      mcp = createMcpHttpServer({
        authToken: TOKEN,
        approvalSecret: SECRET,
        allowedHosts: ['127.0.0.1'],
        defaultTimezone: 'Asia/Karachi',
        log,
        nonces: new PostgresNonceStore(prisma),
        demoTools: false,
        coding: {
          prisma,
          tasks,
          runner,
          github: new GitHubRepos('ghp_test_token_0000000000', {
            fetch: (u, i) => github.fetch(u, i),
          }),
          repos: allowed,
          timezone: 'Asia/Karachi',
        },
      });
      await new Promise<void>((r) => mcp.http.listen(0, '127.0.0.1', () => r()));
      client = new McpToolClient({
        url: `http://127.0.0.1:${(mcp.http.address() as AddressInfo).port}/mcp`,
        token: TOKEN,
        toolCacheMs: 0,
      });
      worker = new TaskRunner(
        prisma,
        tasks,
        {
          [CODING_TASK]: createCodingHandler({
            prisma,
            runner,
            notifications: new NotificationService(prisma),
            budgetUsd: 2,
            maxTurns: 40,
            timeoutMs: 60_000,
            log,
          }),
        },
        { workerId: 'coding-w', heartbeatMs: 50 },
      );
    });
    afterAll(async () => {
      await client.close();
      await mcp.close();
      runnerServer.close();
      await prisma.$disconnect();
    });
    beforeEach(async () => {
      await resetDb(prisma);
      turns = [];
      seen = [];
    });

    it('start → background turn → owner notified with checked test results → status, diff → approved pull request', async () => {
      turns = [
        {
          write: { 'src/limit.ts': 'export const limit = 5;\n' },
          commands: [['pnpm vitest run', true]],
          report: report('Added rate limiting to login.', [
            { command: 'pnpm vitest run', passed: true },
            { command: 'pnpm lint', passed: true }, // claimed, never ran
          ]),
        },
      ];
      const started = await call(
        'coding_start',
        { repo: 'me/demo', instructions: 'Add rate limiting to the login endpoint' },
        { key: 'same' },
      );
      expect(started.isError).toBe(false);
      const id = started.data.taskId as string;
      expect(started.data).toMatchObject({
        status: 'queued',
        repo: 'me/demo',
        branch: expect.stringMatching(
          /^claude\/add-rate-limiting-to-the-login-endpoint-[0-9a-f]{8}$/,
        ),
      });
      // the same tool call delivered twice starts one task
      expect(
        (
          await call(
            'coding_start',
            { repo: 'me/demo', instructions: 'Add rate limiting to the login endpoint' },
            { key: 'same' },
          )
        ).data.taskId,
      ).toBe(id);
      expect(await prisma.task.count({ where: { type: CODING_TASK } })).toBe(1);
      // it is queued for the coding queue, not the chat queue
      expect((await prisma.outboxEvent.findFirstOrThrow()).payload).toMatchObject({
        queue: 'alfred-coding',
      });

      expect(await work(id)).toBe('ran');
      const t = await row(id);
      expect(t).toMatchObject({
        status: 'completed',
        sessionId: 'session-1',
        turns: 1,
        base: 'main',
        baseSha: origin.sha,
      });
      expect(t.costUsd).toBeCloseTo(0.25);

      const n = await prisma.notification.findFirstOrThrow({ where: { kind: 'coding' } });
      expect(n.title).toBe('Claude finished: Add rate limiting to the login endpoint');
      expect(n.body).toContain('Added rate limiting to login.');
      expect(n.body).toContain('Changed 1 file (+1 −0): src/limit.ts.');
      expect(n.body).toContain('pnpm vitest run passed (checked)');
      expect(n.body).toContain('pnpm lint reported passed, not seen in the run');

      const st = (await call('coding_status', { taskId: id })).data.task;
      expect(st).toMatchObject({
        status: 'completed',
        report: {
          tests: [
            { command: 'pnpm vitest run', claimed: 'passed', check: 'verified' },
            { command: 'pnpm lint', claimed: 'passed', check: 'unverified' },
          ],
        },
        changes: { files: 1, paths: ['src/limit.ts'] },
        headSha: t.headSha,
        pullRequest: null,
      });
      expect(st.progress).toEqual(['Write: src/limit.ts', 'Bash: pnpm vitest run']);
      expect((await call('coding_status', {})).data.tasks).toHaveLength(1);
      const diff = (await call('coding_diff', { taskId: id, file: 'src/limit.ts' })).data;
      expect(diff.diff).toContain('+export const limit = 5;');

      // ---- pull request: approval required, bound to the exact work
      const args = { taskId: id, repo: 'me/demo', headSha: t.headSha, title: 'Rate-limit login' };
      expect(JSON.stringify((await call('coding_create_pr', args)).data)).toMatch(
        /approval_required/,
      );
      const stale = { ...args, headSha: 'f'.repeat(40) };
      expect(
        (await call('coding_create_pr', stale, { grant: grantFor(stale) })).data.message,
      ).toMatch(/changed after this was approved/);
      const pr = await call('coding_create_pr', args, { grant: grantFor(args) });
      expect(pr.isError).toBe(false);
      expect(pr.data).toMatchObject({
        number: 1,
        url: 'https://github.com/me/demo/pull/1',
        created: true,
        branch: t.branch,
      });
      expect(github.pulls[0]).toMatchObject({
        head: t.branch,
        base: 'main',
        title: 'Rate-limit login',
      });
      expect(github.pulls[0]!.body).toContain('pnpm vitest run passed (checked)');
      expect(github.refs.get(t.branch)).toBe(pr.data.commitSha);
      expect(github.commits.get(pr.data.commitSha)?.parents).toEqual([origin.sha]);
      // an unknown outcome retried (new approval) reuses the commit and the open pull request
      const writes = github.calls.filter((c) => c.startsWith('POST')).length;
      const again = await call('coding_create_pr', args, { grant: grantFor(args) });
      expect(again.data).toMatchObject({ number: 1, created: false, commitSha: pr.data.commitSha });
      expect(
        github.calls.filter((c) => c.startsWith('POST /git/commits') || c.startsWith('POST /pulls'))
          .length,
      ).toBe(2);
      expect(github.calls.filter((c) => c.startsWith('POST')).length - writes).toBe(2); // blob + tree only
      const verified = await call('coding_verify_pr', {
        repo: 'me/demo',
        number: 1,
        commitSha: pr.data.commitSha,
      });
      expect(verified.data).toMatchObject({ verified: true, mergeable: true });
      expect((await row(id)).prUrl).toBe('https://github.com/me/demo/pull/1');

      // what the owner reads before approving: built from coding_status, not from the model's words
      const text = describeApproval({
        tool: 'coding_create_pr',
        account: 'me/demo',
        args,
        preview: { task: st },
        expiresAt: new Date(Date.now() + 3600_000),
      });
      expect(text).toContain("Want me to push Claude's work to me/demo and open a pull request?");
      expect(text).toContain('Changes: 1 file (+1 −0): src/limit.ts');
      expect(text).toContain('pnpm vitest run passed (checked)');
    });

    it('a follow-up sent while Claude works becomes the next turn of the same session; one notice at the end', async () => {
      let release!: () => void;
      turns = [
        {
          hold: new Promise<void>((r) => (release = r)),
          write: { 'a.ts': 'memory\n' },
          report: report('in-memory cache'),
        },
        { write: { 'a.ts': 'redis\n' }, report: report('switched to Redis') },
      ];
      const id = (await call('coding_start', { repo: 'me/demo', instructions: 'Add a cache' })).data
        .taskId as string;
      const running = work(id);
      await until(async () => (await row(id)).status === 'running' && seen.length === 1);
      const m = await call('coding_message', { taskId: id, message: 'Use Redis instead' });
      expect(m.data).toMatchObject({
        status: 'running',
        note: expect.stringMatching(/as soon as its current step ends/),
      });
      release();
      await running;
      const t = await row(id);
      expect(t).toMatchObject({ status: 'completed', turns: 2, pending: [] });
      expect(seen.map((s) => [s.prompt, s.options.resume])).toEqual([
        ['Add a cache', undefined],
        ['Use Redis instead', 'session-1'],
      ]);
      expect(t.diff).toContain('+redis');
      const notes = await prisma.notification.findMany({ where: { kind: 'coding' } });
      expect(notes).toHaveLength(1);
      expect(notes[0]!.body).toContain('switched to Redis');
    });

    it('stop: a running turn is cancelled within a heartbeat; work so far stays', async () => {
      turns = [{ hold: new Promise<void>(() => undefined), report: report('x') }];
      const id = (await call('coding_start', { repo: 'me/demo', instructions: 'Refactor auth' }))
        .data.taskId as string;
      const running = work(id);
      await until(async () => seen.length === 1);
      expect((await call('coding_cancel', { taskId: id })).data).toMatchObject({
        status: 'stopping',
      });
      await running;
      expect(await row(id)).toMatchObject({
        status: 'cancelled',
        lastError: 'stopped by the owner',
      });
      const task = await prisma.task.findUniqueOrThrow({
        where: { id: (await row(id)).currentTaskId! },
      });
      expect(task.status).toBe('CANCELLED');
      expect((await call('coding_cancel', { taskId: id })).data.status).toBe('cancelled');
    });

    it('a worker restart mid-turn leaves the task interrupted (never silently re-run); "continue" resumes the session', async () => {
      turns = [
        { write: { 'b.ts': '1\n' }, report: report('first part') },
        { report: report('finished the rest') },
      ];
      const id = (await call('coding_start', { repo: 'me/demo', instructions: 'Big change' })).data
        .taskId as string;
      await work(id);
      // the next turn was running when its worker died: the reaper re-queues the task, the handler sees it
      const again = await call('coding_message', { taskId: id, message: 'part two' });
      expect(again.data.status).toBe('queued');
      const cur = await row(id);
      await prisma.codingTask.update({ where: { id }, data: { status: 'running' } });
      await prisma.task.update({ where: { id: cur.currentTaskId! }, data: { attemptCount: 1 } });
      await work(id);
      expect(await row(id)).toMatchObject({
        status: 'interrupted',
        lastError: 'Alfred restarted while Claude was working',
      });
      expect(
        (
          await prisma.notification.findFirstOrThrow({
            where: { kind: 'coding', title: { startsWith: 'Claude stopped' } },
          })
        ).body,
      ).toContain('Say continue to resume it.');
      expect(seen).toHaveLength(1); // nothing ran unasked

      const resume = await call('coding_message', { taskId: id });
      expect(resume.data.status).toBe('queued');
      await work(id);
      expect(await row(id)).toMatchObject({ status: 'completed', turns: 2 });
      expect(seen[1]).toMatchObject({
        prompt: 'Instruction 1: part two\n\nInstruction 2: Continue where you left off.',
        options: { resume: 'session-1' },
      });
    });

    it('without CODING_REPOS any repository the token can see is found by name and can be used', async () => {
      allowed.length = 0;
      try {
        const found = await call('coding_status', { repoQuery: 'portfolio' });
        expect(found.data).toMatchObject({
          repos: [{ repo: 'me/portfolio', private: true, description: 'my website' }],
          reposNote: null,
        });
        expect((await call('coding_status', { repoQuery: 'website' })).data.repos).toHaveLength(1);
        expect((await call('coding_status', {})).data.repos).toHaveLength(2);
        expect(
          (await call('coding_start', { repo: 'me/portfolio', instructions: 'x' })).isError,
        ).toBe(false);
      } finally {
        allowed.push('me/demo');
      }
      // with a list configured, only that list is offered (and enforced)
      expect((await call('coding_status', {})).data).toMatchObject({
        repos: [{ repo: 'me/demo' }],
        reposNote: 'only these repositories are allowed (CODING_REPOS)',
      });
    });

    it('limits, sign-in failures and refused repositories are reported as what they are', async () => {
      expect(
        (await call('coding_start', { repo: 'other/repo', instructions: 'x' })).data.message,
      ).toMatch(/not one of the repositories/);
      turns = [
        { subtype: 'error_max_turns', write: { 'c.ts': '1\n' } },
        { isError: true, assistantError: 'authentication_failed' },
      ];
      const id = (await call('coding_start', { repo: 'me/demo', instructions: 'Long job' })).data
        .taskId as string;
      await work(id);
      expect(await row(id)).toMatchObject({
        status: 'waiting',
        lastError: 'stopped after 7 steps (the per-turn step limit)',
      });
      expect(
        (await prisma.notification.findFirstOrThrow({ where: { kind: 'coding' } })).title,
      ).toBe('Claude paused: Long job');
      await call('coding_message', { taskId: id });
      await work(id);
      const t = await row(id);
      expect(t.status).toBe('failed');
      expect(t.lastError).toMatch(/^Claude could not sign in/);
      // a PR is refused while there is nothing approved to publish... and for another repo
      const args = { taskId: id, repo: 'me/other', headSha: t.headSha!, title: 'x' };
      expect(
        (await call('coding_create_pr', args, { grant: grantFor(args) })).data.message,
      ).toMatch(/works on me\/demo/);
    });
  },
);
