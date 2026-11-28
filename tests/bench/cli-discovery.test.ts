/**
 * CLI discovery benchmark: the real gh 2.104.0 documentation plus 0 / 500 / 2,000 / 5,000 realistic decoy commands
 * (other CLIs sharing words like list, view, logs, run, pipeline, review). Measures search latency and accuracy, what
 * the CLI tools cost in the model's context, and a scripted multi-step investigation (calls, input size, latency).
 *
 *   eval "$(./infrastructure/deployment/test-db.sh)"; BENCH=1 npx vitest run tests/bench/cli-discovery.test.ts
 */
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { buildCatalog } from '@alfred/agent-core';
import { PROGRAMS } from '@alfred/cli';
import { AgentLimits } from '@alfred/contracts';
import { PostgresNonceStore } from '@alfred/database';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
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
import { resetDb, TEST_DB_URL, testPrisma } from '../helpers/db.js';
import { FakeGhRunner } from '../helpers/fake-gh-runner.js';

const run = process.env.BENCH && TEST_DB_URL ? describe : describe.skip;
const log = createLogger({ service: 'bench', level: 'silent' });
const SECRET = 's'.repeat(40);
const TOKEN = 't'.repeat(40);

const QUERIES: Array<[string, string]> = [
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

const NOUNS = [
  'cluster',
  'pod',
  'deployment',
  'service',
  'volume',
  'image',
  'container',
  'bucket',
  'function',
  'queue',
  'topic',
  'secret',
  'job',
  'pipeline',
  'build',
  'artifact',
  'database',
  'backup',
  'snapshot',
  'user',
  'role',
  'policy',
  'network',
  'instance',
  'metric',
  'alert',
  'dashboard',
  'branch',
  'commit',
  'ticket',
  'review',
  'check',
  'environment',
  'release',
  'run',
];
const VERBS = [
  'list',
  'view',
  'get',
  'describe',
  'create',
  'delete',
  'update',
  'logs',
  'status',
  'watch',
  'rerun',
  'cancel',
  'restart',
  'scale',
  'export',
  'search',
  'sync',
  'comment',
  'merge',
];
const QUAL = [
  'in a project',
  'and their status',
  'for a failed job',
  'with filters',
  'across accounts',
  'of a pipeline run',
  'for a release',
  'with review comments',
  'in the current workspace',
  'and recent logs',
];

async function seedDecoys(prisma: ReturnType<typeof testPrisma>, n: number) {
  if (!n) return;
  const programs = ['cloudctl', 'kubeish', 'pipe', 'tracker', 'dbadmin'];
  for (const p of programs)
    await prisma.cliProgram.create({ data: { name: p, version: '1.0.0', docsVersion: '1.0.0' } });
  const rows = Array.from({ length: n }, (_, i) => {
    const noun = NOUNS[i % NOUNS.length]!;
    const verb = VERBS[Math.floor(i / NOUNS.length) % VERBS.length]!;
    return {
      program: programs[i % programs.length]!,
      command: `${noun} ${verb}${i >= NOUNS.length * VERBS.length ? `-${i}` : ''}`,
      summary: `${verb[0]!.toUpperCase()}${verb.slice(1)} ${noun}s ${QUAL[i % QUAL.length]}`,
      usage: `x ${noun} ${verb} [flags]`,
      flags: `      --name string   The ${noun} name\n      --output string   Output format`,
      flagDocs: [],
      jsonFields: [],
      useCases: `${noun} ${verb} ${QUAL[(i * 7) % QUAL.length]}`,
      operation: 'read',
      version: '1.0.0',
      source: 'synthetic benchmark decoy',
      verifiedAt: new Date(),
    };
  });
  for (let i = 0; i < rows.length; i += 1000)
    await prisma.cliCommand.createMany({ data: rows.slice(i, i + 1000) });
  await prisma.$executeRaw`
    UPDATE cli_commands SET search =
      setweight(to_tsvector('english', program || ' ' || replace(command, '-', ' ')), 'A') ||
      setweight(to_tsvector('english', summary), 'A') || setweight(to_tsvector('english', "useCases"), 'B') ||
      setweight(to_tsvector('english', flags), 'C') WHERE program <> 'gh'`;
}

const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;

run('CLI discovery at registry scale', () => {
  it('measures', { timeout: 10 * 60_000 }, async () => {
    const prisma = testPrisma();
    const runner = new FakeGhRunner();
    runner.docsFrom = '2.104.0'; // the version the image pins
    runner.version = '2.104.0';
    const registry = new CliRegistry(prisma, runner, PROGRAMS, log);
    const srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: SECRET,
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log,
      nonces: new PostgresNonceStore(prisma),
      demoTools: false,
      cli: { prisma, registry, runner, programs: PROGRAMS, allowWrites: true },
    });
    await new Promise<void>((r) => srv.http.listen(0, '127.0.0.1', () => r()));
    const client = new McpToolClient({
      url: `http://127.0.0.1:${(srv.http.address() as AddressInfo).port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
    const tool = (name: string, args: unknown, id: string) => ({
      toolCalls: [{ id, name, arguments: args }],
    });
    const script = (): ScriptStep[] => [
      tool(
        'use_tools',
        { names: ['cli_search', 'cli_help', 'cli_execute', 'cli_read_output'] },
        'u',
      ),
      tool('cli_search', { query: 'why did the CI build fail', program: 'gh' }, 's'),
      tool('cli_help', { program: 'gh', command: 'run view' }, 'h'),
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
      (req) =>
        tool(
          'cli_read_output',
          {
            outputId: /outputId\\*"\s*:\s*\\*"([0-9a-f-]{36})/.exec(
              JSON.stringify(req.messages.at(-1)),
            )?.[1],
            find: 'error',
          },
          'g',
        ),
      { text: 'It failed in Run tests: src/parser.ts:41.' },
    ];

    const out: Record<string, unknown> = {};
    for (const n of [0, 500, 2000, 5000]) {
      await resetDb(prisma);
      await registry.syncAll();
      await seedDecoys(prisma, n);
      const total = await prisma.cliCommand.count();
      const lat: number[] = [];
      const acc = { gh: { top1: 0, top5: 0 }, all: { top1: 0, top5: 0 } };
      let responseBytes = 0;
      for (let rep = 0; rep < 3; rep++)
        for (const [q, want] of QUERIES)
          for (const scope of ['gh', 'all'] as const) {
            const t0 = performance.now();
            const r = await client.callTool({
              name: 'cli_search',
              args: { query: q, ...(scope === 'gh' ? { program: 'gh' } : {}) },
              correlationId: 'b',
              timeoutMs: 10_000,
            });
            lat.push(performance.now() - t0);
            const hits = ((r.data as { hits: Array<{ command: string }> }).hits ?? []).map(
              (h) => h.command,
            );
            responseBytes = Math.max(responseBytes, JSON.stringify(r.data).length);
            if (rep === 0) {
              if (hits[0] === `gh ${want}`) acc[scope].top1++;
              if (hits.slice(0, 5).includes(`gh ${want}`)) acc[scope].top5++;
            }
          }
      // registry query alone (no MCP/HTTP), to separate database time from transport
      const db: number[] = [];
      for (const [q] of QUERIES) {
        const t0 = performance.now();
        await registry.search(q, { limit: 8, offset: 0 });
        db.push(performance.now() - t0);
      }
      // what the CLI tools cost the model up front
      const defs = (await client.listTools()).filter((t) => t.name.startsWith('cli_'));
      const allModeChars = JSON.stringify(defs).length;
      const catalogChars = buildCatalog(defs).length - buildCatalog([]).length;
      // a scripted multi-step investigation, end to end
      const llm = new ScriptedProvider(script());
      const tasks = new TaskService(prisma);
      const handler = createAgentRunHandler({
        prisma,
        llm,
        tools: client,
        permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
        registry: defaultRegistry,
        limits: AgentLimits.parse({}),
        approvals: new ApprovalService(prisma, tasks, { secret: SECRET }),
        conversations: new ConversationService(prisma),
        memories: new MemoryService(prisma),
        timezone: 'Asia/Karachi',
        architecture: { toolMode: 'catalog' },
        log,
      });
      const s = await new RunService(prisma, tasks).start({
        message: 'why did the last CI run on o/r fail?',
        origin: 'api',
      });
      const t0 = performance.now();
      await new TaskRunner(prisma, tasks, { [AGENT_RUN_TASK]: handler }, { workerId: 'b' }).process(
        s.taskId,
      );
      const e2e = performance.now() - t0;
      const status = (await prisma.agentRun.findUniqueOrThrow({ where: { id: s.runId } })).status;
      expect(status).toBe('SUCCEEDED');
      const sizes = llm.requests.map((r) => JSON.stringify(r).length);
      out[`registry_${total}`] = {
        commands: total,
        searchMs: { p50: Math.round(pct(lat, 0.5)), p95: Math.round(pct(lat, 0.95)) },
        searchDbMs: { p50: +pct(db, 0.5).toFixed(1), p95: +pct(db, 0.95).toFixed(1) },
        accuracy: {
          ghFiltered: `top1 ${acc.gh.top1}/${QUERIES.length}, top5 ${acc.gh.top5}/${QUERIES.length}`,
          unfiltered: `top1 ${acc.all.top1}/${QUERIES.length}, top5 ${acc.all.top5}/${QUERIES.length}`,
        },
        largestSearchResultChars: responseBytes,
        initialContext: {
          catalogModeChars: catalogChars,
          allModeToolDefChars: allModeChars,
          firstRequestChars: sizes[0],
        },
        scriptedInvestigation: {
          llmCalls: llm.requests.length,
          totalInputChars: sizes.reduce((a, b) => a + b, 0),
          largestRequestChars: Math.max(...sizes),
          e2eMs: Math.round(e2e),
        },
      };
    }
    console.log('BENCH', JSON.stringify(out));
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(out, null, 2));
    await client.close();
    await srv.close();
    await prisma.$disconnect();
  });
});
