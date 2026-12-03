import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresNonceStore, type PrismaClient } from '@alfred/database';
import { ArtifactStore, NotificationDispatcher, NotificationService } from '@alfred/integrations';
import { GitHubRepos, HttpCodingRunner } from '@alfred/integrations/coding';
import { McpToolClient } from '@alfred/mcp-client';
import { createLogger } from '@alfred/observability';
import {
  accountFor,
  DefaultPermissionEngine,
  defaultRegistry,
  issueGrant,
} from '@alfred/permissions';
import {
  AGENT_RUN_TASK,
  ApprovalService,
  CODING_TASK,
  createAgentRunHandler,
  RunService,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { describeApproval, FakeTransport, WhatsAppChannel } from '@alfred/whatsapp';
import { AgentLimits } from '@alfred/contracts';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { ConversationService, MemoryService } from '@alfred/memory';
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
    const repo = (name: string, description: string) => ({
      repo: name,
      private: true,
      defaultBranch: 'main',
      description,
      pushedAt: null,
    });
    const VISIBLE = [repo('me/demo', 'demo app'), repo('me/portfolio', 'my website')];
    /** What the runner's token can see; a test may change it, null = GitHub refuses the list. */
    let visible: typeof VISIBLE | null = VISIBLE;
    /** Repositories the remote refuses to clone. */
    const gone = ['your/repo', 'me/locked'];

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
        workspaces: new Workspaces({
          root,
          remote: (r) => (gone.includes(r) ? join(root, 'no-such-repository') : origin.bare),
          maxDiskMb: 100_000,
        }),
        // each test sets `turns`; the runner reads them through this indirection
        query: ((p: never) => scriptedQuery(turns.splice(0, 1), seen)(p)) as never,
        claudeEnv: { PATH: process.env.PATH },
        sessionsRoot: join(root, 'claude'),
        concurrency: 1,
        workspaceDays: 7,
        log,
        listRepos: async () => {
          if (!visible) throw new Error('GitHub refused the repository list (502)');
          return visible;
        },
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
          artifacts: new ArtifactStore(prisma),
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
            artifacts: new ArtifactStore(prisma),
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
      visible = VISIBLE;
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

    /** A run whose owner message is `message`: tool calls keyed to it can be traced back to what was said. */
    const ownerSaid = async (message: string) =>
      new RunService(prisma, tasks).start({ message, origin: 'whatsapp' });
    const startOn = (name: string, o: { key?: string; base?: string } = {}) =>
      call(
        'coding_start',
        { repo: name, instructions: 'x', ...(o.base ? { base: o.base } : {}) },
        { key: o.key },
      );

    describe('which repository a task may start on (no CODING_REPOS)', () => {
      beforeEach(() => void (allowed.length = 0));
      afterEach(() => void allowed.splice(0, allowed.length, 'me/demo'));

      /** Refused with a reason the model can act on, and nothing was queued. */
      const refused = async (name: string, error: string, o: { base?: string } = {}) => {
        const r = await startOn(name, o);
        expect(r).toMatchObject({ isError: true, data: { error } });
        expect(await prisma.codingTask.count()).toBe(0);
        expect(await prisma.task.count({ where: { type: CODING_TASK } })).toBe(0);
        return r.data;
      };

      it.each([
        ['portfolio', 'me/portfolio'],
        ['Portfolio', 'me/portfolio'],
        ['ME/Demo', 'me/demo'],
        ['https://github.com/me/demo.git', 'me/demo'],
      ])('resolves "%s" to %s', async (said, full) => {
        const r = await startOn(said);
        expect(r).toMatchObject({ isError: false, data: { repo: full, status: 'queued' } });
        expect((await row(r.data.taskId as string)).repo).toBe(full);
      });

      it('finds a name inside a longer one only as a whole word', async () => {
        visible = [repo('me/AquaPulse', ''), repo('me/rapid', '')];
        expect((await startOn('aqua pulse')).data.repo).toBe('me/AquaPulse');
        expect((await startOn('pulse')).data.repo).toBe('me/AquaPulse');
        expect((await startOn('api')).data.error).toBe('repository_not_found');
      });

      it('asks which one when a name matches several', async () => {
        visible = [...VISIBLE, repo('org/portfolio', '')];
        expect((await refused('portfolio', 'repository_ambiguous')).candidates).toEqual([
          'me/portfolio',
          'org/portfolio',
        ]);
        // the full name is not ambiguous
        expect((await startOn('org/portfolio')).data.repo).toBe('org/portfolio');
      });

      it('refuses names nothing matches, offering what the description suggests', async () => {
        expect((await refused('zebra', 'repository_not_found')).candidates).toEqual([]);
        await refused('not/a/repository', 'repository_not_found');
        expect((await refused('website', 'repository_not_found')).candidates).toEqual([
          'me/portfolio',
        ]);
      });

      it('refuses a full name that is made up, or that only the model knows', async () => {
        await refused('your/repo', 'repository_not_confirmed');
        const s = await ownerSaid('have claude look at your/repo');
        // even named by the owner it has to exist
        const r = await startOn('your/repo', { key: `${s.runId}:c1` });
        expect(r.data.error).toBe('repository_not_accessible');
        expect((await refused('them/demo', 'repository_not_confirmed')).candidates).toEqual([
          'me/demo',
        ]);
      });

      it('works on someone else’s repository that the owner named in full', async () => {
        const other = await ownerSaid('review them/public-fork');
        expect((await startOn('them/public', { key: `${other.runId}:c1` })).data.error).toBe(
          'repository_not_confirmed',
        );
        const s = await ownerSaid('review https://github.com/Them/Public please');
        expect(await startOn('them/public', { key: `${s.runId}:c2` })).toMatchObject({
          isError: false,
          data: { repo: 'them/public' },
        });
      });

      it('refuses what cannot be cloned, a missing branch, and what cannot be checked', async () => {
        visible = [...VISIBLE, repo('me/locked', '')];
        await refused('locked', 'repository_not_accessible');
        await refused('demo', 'branch_not_found', { base: 'no-such-branch' });
        expect((await startOn('demo', { base: 'main' })).isError).toBe(false);
        await resetDb(prisma);
        visible = null;
        await refused('demo', 'repository_unverified');
      });
    });

    it('with CODING_REPOS only that list is resolved from', async () => {
      expect((await startOn('demo')).data.repo).toBe('me/demo');
      expect((await startOn('portfolio')).data.error).toBe('repository_not_found');
      const s = await ownerSaid('use me/portfolio');
      expect((await startOn('me/portfolio', { key: `${s.runId}:c1` })).data.error).toBe(
        'repository_not_allowed',
      );
    });

    describe('a task that ends before the reply announcing it', () => {
      const OWNER = '923001234567';
      const sent = async () =>
        (await prisma.channelOutbound.findMany({ orderBy: { createdAt: 'asc' } })).map(
          (m) => m.kind,
        );

      /** One chat run that delegates; the coding turn ends and notices are dispatched before the model replies. */
      async function delegate(turn: ScriptedTurn) {
        turns = [turn];
        const runs = new RunService(prisma, tasks);
        const channel = new WhatsAppChannel(
          {
            prisma,
            transport: new FakeTransport(),
            runs,
            approvals: new ApprovalService(prisma, tasks, { secret: SECRET }),
          },
          { owner: `+${OWNER}`, quietMs: 0 },
          OWNER,
        );
        const dispatcher = new NotificationDispatcher(prisma, [channel.notificationChannel()]);
        const handler = createAgentRunHandler({
          prisma,
          llm: new ScriptedProvider([
            {
              toolCalls: [
                { id: 'c1', name: 'coding_start', arguments: { repo: 'demo', instructions: 'x' } },
              ],
            },
            { text: 'Queued, I will tell you when Claude is done.' },
          ]),
          tools: {
            listTools: () => client.listTools(),
            callTool: async (r) => {
              const out = await client.callTool(r);
              const t = await prisma.codingTask.findFirstOrThrow();
              await work(t.id);
              await dispatcher.tick();
              return out;
            },
          },
          permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
          registry: defaultRegistry,
          limits: AgentLimits.parse({}),
          approvals: new ApprovalService(prisma, tasks, { secret: SECRET }),
          conversations: new ConversationService(prisma),
          memories: new MemoryService(prisma),
          timezone: 'Asia/Karachi',
          log,
        });
        const s = await runs.start({ message: 'have claude check demo', origin: 'whatsapp' });
        await new TaskRunner(
          prisma,
          tasks,
          { [AGENT_RUN_TASK]: handler },
          { workerId: 'a' },
        ).process(s.taskId);
        return { channel, dispatcher };
      }

      it.each([
        ['fails', { isError: true, assistantError: 'authentication_failed' }, 'failed'],
        ['finishes', { report: report('All good.') }, 'completed'],
      ] as const)('%s: the reply is sent first', async (_, turn, status) => {
        const { channel, dispatcher } = await delegate(turn as ScriptedTurn);
        expect((await prisma.codingTask.findFirstOrThrow()).status).toBe(status);
        // the run is over but its reply is not queued yet: still waiting, and not spinning
        await dispatcher.tick();
        expect(await sent()).toEqual([]);
        expect((await dispatcher.nextDueAt())!.getTime()).toBeGreaterThan(Date.now() + 60_000);
        await channel.settler.tick();
        await dispatcher.tick();
        expect(await sent()).toEqual(['reply', 'notification']);
      });

      it('a notice that carries files sends them right after its text, once', async () => {
        const a = await new ArtifactStore(prisma).put({
          direction: 'OUT',
          source: 'generated',
          filename: 'r.md',
          mimeType: 'text/markdown',
          data: Buffer.from('# r'),
        });
        const channel = new WhatsAppChannel(
          {
            prisma,
            transport: new FakeTransport(),
            runs: new RunService(prisma, tasks),
            approvals: new ApprovalService(prisma, tasks, { secret: SECRET }),
          },
          { owner: `+${OWNER}`, quietMs: 0 },
          OWNER,
        );
        const dispatcher = new NotificationDispatcher(prisma, [channel.notificationChannel()]);
        await new NotificationService(prisma).notify({
          kind: 'coding',
          dedupeKey: 'files-1',
          title: 'Claude finished: r',
          body: 'Done.',
          urgent: false,
          data: { attachmentIds: [a.id] },
        });
        await dispatcher.tick();
        await dispatcher.tick();
        const rows = await prisma.channelOutbound.findMany({ orderBy: { createdAt: 'asc' } });
        expect(rows.map((r) => [r.attachmentId, r.recipient])).toEqual([
          [null, null],
          [a.id, null], // the owner's own chat, never anyone else
        ]);
        expect(rows[0]!.text).toContain('Claude finished: r');
        // the owner's reply to a notice ("it's done") must find it in the conversation the model reads
        const msg = await prisma.message.findFirstOrThrow({ orderBy: { seq: 'desc' } });
        expect(msg).toMatchObject({ role: 'ASSISTANT', runId: null });
        expect(msg.content).toContain('Claude finished: r');
      });

      it('holds only coding notices, and not for ever', async () => {
        const { dispatcher } = await delegate({ report: report('All good.') });
        await new NotificationService(prisma).notify({
          kind: 'reminder',
          dedupeKey: 'r1',
          title: 'Reminder',
          body: 'water the plants',
          urgent: true,
        });
        await dispatcher.tick();
        expect(await sent()).toEqual(['notification']);
        await prisma.notification.updateMany({
          where: { kind: 'coding' },
          data: { createdAt: new Date(Date.now() - 16 * 60_000) },
        });
        await dispatcher.tick();
        expect(await sent()).toEqual(['notification', 'notification']);
      });
    });

    it('a task with no repository: Claude writes a document and the owner receives it with the completion message', async () => {
      turns = [
        {
          write: {
            '.alfred-out/report.md': '# Q3 report\n',
            '.alfred-out/figures.csv': 'a,b\n1,2\n',
            'build.py': 'print(1)\n',
          },
          report: report('Wrote the report.'),
        },
      ];
      const started = await call('coding_start', {
        instructions: 'Write me a Q3 report',
        sendFiles: true,
      });
      expect(started.isError).toBe(false);
      expect(started.data).toMatchObject({ repo: null, status: 'queued' });
      expect(started.data.note).toContain('no repository');
      const id = started.data.taskId as string;
      // a base branch means nothing without a repository
      expect((await call('coding_start', { instructions: 'x', base: 'dev' })).data.message).toMatch(
        /only applies to a repository/,
      );

      expect(await work(id)).toBe('ran');
      const t = await row(id);
      expect(t).toMatchObject({ status: 'completed', repo: null, base: 'main', sendFiles: true });

      const n = await prisma.notification.findFirstOrThrow({ where: { kind: 'coding' } });
      expect(n.body).toContain('No repository (scratch work)');
      expect(n.body).toContain('Files: figures.csv (1 kB), report.md (1 kB).');
      expect(n.body).toContain('Sending them to you now.');
      expect(n.body).not.toContain('pull request');
      const ids = (n.data as { attachmentIds: string[] }).attachmentIds;
      const stored = await prisma.attachment.findMany({
        where: { id: { in: ids } },
        orderBy: { filename: 'asc' },
      });
      expect(stored.map((a) => [a.filename, a.direction, a.mimeType])).toEqual([
        ['figures.csv', 'OUT', 'text/csv'],
        ['report.md', 'OUT', 'text/markdown'],
      ]);
      expect(Buffer.from(stored[1]!.data).toString()).toBe('# Q3 report\n');

      const st = (await call('coding_status', { taskId: id })).data.task;
      expect(st).toMatchObject({
        repo: null,
        files: [
          { path: '.alfred-out/figures.csv', sizeBytes: 8 },
          { path: '.alfred-out/report.md', sizeBytes: 12 },
        ],
        changes: { files: 1, paths: ['build.py'] }, // the documents are not part of the work
      });
      // no repository, no pull request
      const args = { taskId: id, repo: 'me/demo', headSha: t.headSha, title: 'x' };
      expect(
        (await call('coding_create_pr', args, { grant: grantFor(args) })).data.message,
      ).toMatch(/no repository/);
    });

    it('files that were not asked for are listed and sent on request; only files of the task can be sent', async () => {
      turns = [{ write: { '.alfred-out/summary.txt': 'hello\n' }, report: report('Done.') }];
      const id = (await call('coding_start', { instructions: 'summarise it' })).data.taskId;
      await work(id);
      const n = await prisma.notification.findFirstOrThrow({ where: { kind: 'coding' } });
      expect(n.body).toContain('Files: summary.txt (1 kB).');
      expect(n.body).toContain('Ask me to send the file and I will.');
      expect((n.data as { attachmentIds?: string[] }).attachmentIds).toBeUndefined();
      expect(await prisma.attachment.count()).toBe(0); // nothing is copied until it is wanted

      const sent = await call('coding_send_files', { taskId: id, caption: 'here you go' });
      expect(sent.isError).toBe(false);
      // WhatsApp is not linked in this test: queued, and said so rather than claimed as sent
      expect(sent.data).toMatchObject({
        ok: true,
        files: [{ path: '.alfred-out/summary.txt', filename: 'summary.txt', status: 'queued' }],
      });
      const out = await prisma.channelOutbound.findMany({ where: { attachmentId: { not: null } } });
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ text: 'here you go', recipient: null, status: 'PENDING' });

      // a path outside the task, git internals and a missing file are refused per file, nothing else is sent
      const bad = await call('coding_send_files', {
        taskId: id,
        paths: [`../../meta/${id}.json`, '.git/config', 'nope.pdf'],
      });
      expect(bad.data.ok).toBe(false);
      expect(bad.data.files.map((f: { status: string }) => f.status)).toEqual([
        'failed',
        'failed',
        'failed',
      ]);
      expect(await prisma.channelOutbound.count({ where: { attachmentId: { not: null } } })).toBe(
        1,
      );
      // a task with nothing to send says so
      turns = [{ report: report('Looked, nothing to hand over.') }];
      const none = (await call('coding_start', { instructions: 'think' })).data.taskId;
      await work(none);
      expect((await call('coding_send_files', { taskId: none })).data.message).toMatch(
        /no file for the owner/,
      );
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
