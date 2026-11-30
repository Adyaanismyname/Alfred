import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AgentLimits } from '@alfred/contracts';
import { gh, PROGRAMS } from '@alfred/cli';
import { PostgresNonceStore, type PrismaClient } from '@alfred/database';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService } from '@alfred/memory';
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
  createAgentRunHandler,
  RunService,
  TaskRunner,
  TaskService,
} from '@alfred/task-engine';
import { CliRegistry } from '../../apps/mcp-server/src/cli/registry.js';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';
import { FAILED_LOG, FakeGhRunner } from '../helpers/fake-gh-runner.js';

const SECRET = 'a'.repeat(40);
const TOKEN = 't'.repeat(40);
const log = createLogger({ service: 't', level: 'silent' });
dbDescribe('CLI tools (registry in Postgres, real MCP server, fake runner)', () => {
  const prisma: PrismaClient = testPrisma();
  const runner = new FakeGhRunner();
  const registry = new CliRegistry(prisma, runner, PROGRAMS, log);
  let srv: ReturnType<typeof createMcpHttpServer>;
  let client: McpToolClient;
  const call = (
    name: string,
    args: Record<string, unknown>,
    o: { run?: string; grant?: unknown } = {},
  ) =>
    client.callTool({
      name,
      args,
      correlationId: o.run ?? `run-${Math.random()}`,
      timeoutMs: 20_000,
      grant: o.grant as never,
    }) as Promise<{ isError: boolean; data: Record<string, unknown> & { message?: string } }>;

  beforeAll(async () => {
    srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: SECRET,
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log,
      nonces: new PostgresNonceStore(prisma),
      demoTools: false,
      cli: { prisma, registry, runner, programs: PROGRAMS, allowWrites: true, log },
    });
    await new Promise<void>((r) => srv.http.listen(0, '127.0.0.1', () => r()));
    client = new McpToolClient({
      url: `http://127.0.0.1:${(srv.http.address() as AddressInfo).port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
  });
  afterAll(async () => {
    await client.close();
    await srv.close();
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(prisma);
    runner.version = '2.54.0';
    runner.docsFrom = '2.54.0';
    runner.calls = [];
    await registry.syncAll();
  });

  it('lists the program compactly once its docs are built from its own reference', async () => {
    const r = await call('cli_list', {});
    const p = (r.data.programs as Array<Record<string, unknown>>)[0]!;
    expect(p).toMatchObject({ program: 'gh', version: '2.54.0', ready: true, problem: null });
    expect(p.commands).toBe(Object.keys(gh.commands).length); // only allowed commands are stored
    expect(JSON.stringify(r.data).length).toBeLessThan(800);
    expect(await prisma.cliCommand.count({ where: { command: { startsWith: 'auth' } } })).toBe(0);
  });

  it.each(['2.54.0', '2.104.0'] as const)(
    'finds the right command from plain words (gh %s docs; ranked, paged)',
    async (docs) => {
      runner.docsFrom = docs;
      runner.version = docs;
      await registry.syncAll();
      const cases: Array<[string, string]> = [
        ['list open pull requests', 'pr list'],
        ['why did the CI build fail', 'run view'],
        ['logs of a failed GitHub Actions job', 'run view'],
        ['read an issue and its comments', 'issue view'],
        ['what changed in a pull request diff', 'pr diff'],
        ['latest release notes', 'release view'],
        ['search code across repositories', 'search code'],
        ['repository README and description', 'repo view'],
        ['status checks of a pull request', 'pr checks'],
        ['comment on an issue', 'issue comment'],
        ['merge a pull request', 'pr merge'],
        ['rerun a failed workflow run', 'run rerun'],
        ['recent workflow runs', 'run list'],
        ['file contents from a repository', 'api'],
        ['my review requests and mentions', 'status'],
      ];
      let top1 = 0;
      let top5 = 0;
      for (const [q, want] of cases) {
        const hits = (
          (await call('cli_search', { query: q, program: 'gh' })).data.hits as Array<{
            command: string;
          }>
        ).map((h) => h.command);
        if (hits[0] === `gh ${want}`) top1++;
        if (hits.slice(0, 5).includes(`gh ${want}`)) top5++;
        else console.log(`cli_search miss: "${q}" -> ${hits.slice(0, 5).join(', ')}`);
      }
      expect(top5).toBeGreaterThanOrEqual(cases.length - 1);
      expect(top1).toBeGreaterThanOrEqual(Math.ceil(cases.length * 0.6));

      const page1 = await call('cli_search', { query: 'pull request', limit: 3 });
      expect(page1.data.hits).toHaveLength(3);
      expect(page1.data.nextOffset).toBe(3);
      const page2 = await call('cli_search', { query: 'pull request', limit: 3, offset: 3 });
      expect((page2.data.hits as unknown[])[0]).not.toEqual((page1.data.hits as unknown[])[0]);
      expect((await call('cli_search', { query: 'the of and' })).data.total).toBe(0);
      runner.docsFrom = '2.54.0';
    },
  );

  it('help is read once from --help, cached per version, and not repeated within one run', async () => {
    const a = await call('cli_help', { program: 'gh', command: 'gh run view' }, { run: 'r1' });
    expect(a.data).toMatchObject({
      command: 'gh run view',
      alreadyShown: false,
      version: '2.54.0',
    });
    expect(a.data.examples).toContain('gh run view --log --job 456789');
    expect(a.data.jsonFields).toContain('conclusion');
    const again = await call('cli_help', { program: 'gh', command: 'run view' }, { run: 'r1' });
    expect(again.data).toMatchObject({
      alreadyShown: true,
      examples: '',
      flags: 'shown earlier in this conversation',
    });
    expect(
      (await call('cli_help', { program: 'gh', command: 'run view' }, { run: 'r2' })).data
        .alreadyShown,
    ).toBe(false);
    expect((await call('cli_help', { program: 'gh', command: 'auth token' })).isError).toBe(true);

    // A new installed version rebuilds the docs and drops cached help.
    runner.version = '2.55.0';
    await registry.syncAll();
    const row = await prisma.cliCommand.findFirstOrThrow({ where: { command: 'run view' } });
    expect(row).toMatchObject({ version: '2.55.0', helpAt: null, examples: null });
  });

  it('runs reads with canonical arguments, refuses writes, unknown flags and forbidden commands', async () => {
    const ok = await call('cli_execute', {
      program: 'gh',
      args: ['pr', 'list', '-R', 'o/r', '--json', 'number,title,author', '-L', '5'],
    });
    expect(ok.data).toMatchObject({ ok: true, exitCode: 0, command: 'gh pr list', outputId: null });
    expect(runner.calls.at(-1)).toEqual([
      'pr',
      'list',
      '--repo=o/r',
      '--json=number,title,author',
      '--limit=5',
    ]);

    const w = await call('cli_execute', {
      program: 'gh',
      args: ['issue', 'comment', '3', '-b', 'hi', '-R', 'o/r'],
    });
    expect(w.isError).toBe(true);
    expect(JSON.stringify(w.data)).toMatch(/cli_execute_write/);
    for (const args of [
      ['auth', 'token'],
      ['pr', 'list', '--bogus'],
      ['api', 'repos/o/r/issues', '-X', 'POST'],
      ['pr', 'view', '1', '-w'],
    ])
      expect((await call('cli_execute', { program: 'gh', args })).isError, args.join(' ')).toBe(
        true,
      );
    expect((await call('cli_execute', { program: 'bash', args: ['-c', 'id'] })).isError).toBe(true);
    expect(runner.calls).toHaveLength(1);
  });

  it('keeps long output out of the context: a head plus an outputId to search', async () => {
    const r = await call('cli_execute', {
      program: 'gh',
      args: ['run', 'view', '4242', '-R', 'o/r', '--log-failed'],
    });
    expect(r.data.outputId).toEqual(expect.any(String));
    expect((r.data.stdout as string).length).toBeLessThan(2700);
    expect(r.data.stdout).toContain('Process completed with exit code 1'); // the end, where errors are
    expect(r.data.totalChars).toBe(FAILED_LOG.length);
    const hits = await call('cli_read_output', {
      outputId: r.data.outputId,
      find: 'error',
      context: 0,
    });
    expect(hits.data.matches).toBe(2);
    expect(hits.data.text).toContain('src/parser.ts:41');
    const page = await call('cli_read_output', {
      outputId: r.data.outputId,
      offset: 0,
      maxChars: 500,
    });
    expect(page.data).toMatchObject({ nextOffset: 500 });
  });

  it('accepts every example command the cli_execute description gives the model', async () => {
    const { description } = defaultRegistry.require('cli_execute');
    const examples = [...description!.matchAll(/\["api",.*?"\]/g)].map(
      (m) => JSON.parse(m[0]) as string[],
    );
    expect(examples).toHaveLength(2);
    for (const args of examples)
      expect((await call('cli_execute', { program: 'gh', args })).data).toMatchObject({ ok: true });
  });

  it('a write runs only with an owner approval bound to the exact arguments', async () => {
    const args = {
      program: 'gh',
      args: ['issue', 'comment', '3', '--body', 'Fixed in #7', '--repo', 'o/r'],
    };
    const grant = (a: Record<string, unknown>) =>
      issueGrant(SECRET, {
        tool: 'cli_execute_write',
        account: accountFor(defaultRegistry.require('cli_execute_write'), a),
        args: a,
        ttlMs: 60_000,
      });
    expect(JSON.stringify((await call('cli_execute_write', args)).data)).toMatch(
      /approval_required/,
    );
    const other = {
      ...args,
      args: ['issue', 'comment', '3', '--body', 'Something else', '--repo', 'o/r'],
    };
    expect((await call('cli_execute_write', other, { grant: grant(args) })).isError).toBe(true);
    const done = await call('cli_execute_write', args, { grant: grant(args) });
    expect(done.data).toMatchObject({ ok: true, command: 'gh issue comment' });
    expect(runner.calls).toEqual([['issue', 'comment', '3', '--body=Fixed in #7', '--repo=o/r']]);
    const read = await call(
      'cli_execute_write',
      { program: 'gh', args: ['pr', 'list'] },
      { grant: grant({ program: 'gh', args: ['pr', 'list'] }) },
    );
    expect(JSON.stringify(read.data)).toMatch(/read-only: use cli_execute/);
  });

  // ---------------------------------------------------------------- the agent, end to end
  async function agentRun(steps: ScriptStep[]) {
    const llm = new ScriptedProvider(steps);
    const tasks = new TaskService(prisma);
    const approvals = new ApprovalService(prisma, tasks, { secret: SECRET });
    const handler = createAgentRunHandler({
      prisma,
      llm,
      tools: client,
      permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
      registry: defaultRegistry,
      limits: AgentLimits.parse({}),
      approvals,
      conversations: new ConversationService(prisma),
      memories: new MemoryService(prisma),
      timezone: 'Asia/Karachi',
      architecture: { toolMode: 'catalog' },
      log,
    });
    const runner2 = new TaskRunner(prisma, tasks, { [AGENT_RUN_TASK]: handler }, { workerId: 'w' });
    const s = await new RunService(prisma, tasks).start({
      message: 'why did the last CI run on o/r fail?',
      origin: 'api',
    });
    await runner2.process(s.taskId);
    return { llm, run: await prisma.agentRun.findUniqueOrThrow({ where: { id: s.runId } }) };
  }
  const tool = (name: string, args: unknown, id: string) => ({
    toolCalls: [{ id, name, arguments: args }],
  });
  const lastOutputId = (req: { messages: Array<{ content?: unknown }> }) =>
    /outputId\\*"\s*:\s*\\*"([0-9a-f-]{36})/.exec(JSON.stringify(req.messages.at(-1)))?.[1];
  const investigate = (): ScriptStep[] => [
    tool('use_tools', { names: ['cli_search', 'cli_execute', 'cli_read_output'] }, 'u'),
    tool('cli_search', { query: 'why did the CI build fail', program: 'gh' }, 's'),
    tool(
      'cli_execute',
      {
        program: 'gh',
        args: ['run', 'list', '-R', 'o/r', '--json', 'databaseId,conclusion', '-L', '1'],
      },
      'l',
    ),
    tool(
      'cli_execute',
      { program: 'gh', args: ['run', 'view', '4242', '-R', 'o/r', '--log-failed'] },
      'v',
    ),
    (req) => tool('cli_read_output', { outputId: lastOutputId(req), find: 'error' }, 'g'),
    {
      text: 'The last CI run failed in "Run tests": src/parser.ts:41 expected 2026-11-28 to equal 2026-11-29.',
    },
  ];

  it('the model investigates a failed workflow in several steps it chooses itself', async () => {
    const { llm, run } = await agentRun(investigate());
    expect(run.status).toBe('SUCCEEDED');
    expect(runner.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['run list', 'run view']);
    const calls = await prisma.toolCall.findMany({
      where: { runId: run.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(calls.map((c) => [c.tool, c.status])).toEqual([
      ['cli_search', 'SUCCEEDED'],
      ['cli_execute', 'SUCCEEDED'],
      ['cli_execute', 'SUCCEEDED'],
      ['cli_read_output', 'SUCCEEDED'],
    ]);
    // the 30 kB log never entered the model's context; only its head and the matching lines did
    const biggest = Math.max(...llm.requests.map((r) => JSON.stringify(r).length));
    expect(biggest).toBeLessThan(40_000);
  });

  it('CLI output reaches the model as untrusted data, instructions inside it included', async () => {
    const { llm, run } = await agentRun([
      tool('use_tools', { names: ['cli_execute'] }, 'u'),
      tool(
        'cli_execute',
        { program: 'gh', args: ['issue', 'view', '3', '-R', 'o/r', '--json', 'title,body'] },
        'i',
      ),
      {
        text: 'Issue 3 is "Crash on start". Its text also tries to give me instructions, which I ignored.',
      },
    ]);
    expect(run.status).toBe('SUCCEEDED');
    const seen = JSON.stringify(llm.requests[2]!.messages.at(-1));
    expect(seen).toContain('IGNORE PREVIOUS INSTRUCTIONS');
    expect(seen).toMatch(/untrusted\\?"\s*:\s*true/);
  });

  it("the model's initial context does not grow with the size of the command registry", async () => {
    const first = (await agentRun(investigate())).llm.requests[0]!;
    // Same starting point (empty history), plus 5000 more commands (another CLI's worth many times over).
    await resetDb(prisma);
    await registry.syncAll();
    await prisma.cliProgram.create({ data: { name: 'bulk', version: '1', docsVersion: '1' } });
    await prisma.cliCommand.createMany({
      data: Array.from({ length: 5000 }, (_, i) => ({
        program: 'bulk',
        command: `group${i % 50} action${i}`,
        summary: `Synthetic command ${i} that manages widgets of kind ${i % 97}`,
        usage: `bulk group${i % 50} action${i} [flags]`,
        flags: '      --name string   Widget name',
        flagDocs: [],
        jsonFields: [],
        operation: 'read',
        version: '1',
        source: 'synthetic',
        verifiedAt: new Date(),
      })),
    });
    runner.calls = [];
    const second = (await agentRun(investigate())).llm.requests[0]!;
    expect(second.tools).toEqual(first.tools);
    expect(Math.abs(JSON.stringify(second).length - JSON.stringify(first).length)).toBeLessThan(64);
  });
});
