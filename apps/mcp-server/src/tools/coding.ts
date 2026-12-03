import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { CODING_MAX_DELIVERY, REPO_RE, type CodingTurnResult } from '@alfred/contracts';
import type { PrismaClient } from '@alfred/database';
import type { ArtifactStore } from '@alfred/integrations';
import {
  checkTests,
  describeTests,
  GitHubError,
  storeTaskFiles,
  type CodingRunner,
  type GitHubRepos,
} from '@alfred/integrations/coding';
import { CODING_TASK, type TaskService } from '@alfred/task-engine';
import { formatLocal } from '@alfred/toolkit';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';
import { DELIVERY_NOTE, sendFilesToOwner } from './delivery.js';
import { resolveRepo } from './repo-resolve.js';

export interface CodingToolDeps {
  prisma: PrismaClient;
  tasks: TaskService;
  runner: CodingRunner;
  /** Opens pull requests. Absent: coding_create_pr explains how to enable it. */
  github?: GitHubRepos;
  /** Repositories allowed for delegation; empty = the runner's token's, plus any the owner names in full. */
  repos: string[];
  timezone: string;
  /** Where files for the owner are kept until WhatsApp has sent them. */
  artifacts: Pick<ArtifactStore, 'put'>;
  outboundChanged?: (ms: number) => Promise<void>;
}

const ACTIVE = ['queued', 'running'];
const PAGE = 8000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'task';

const TaskId = z.uuid().describe('the coding task id (from coding_start or coding_status)');

const Summary = z.object({
  taskId: z.string(),
  title: z.string(),
  repo: z.string().nullable().describe('null: a scratch task without a repository'),
  branch: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  updatedAtLocal: z.string(),
});

const Detail = Summary.extend({
  base: z.string().nullable(),
  turns: z.number(),
  createdAt: z.string(),
  createdAtLocal: z.string(),
  instructions: z.array(z.string()).describe('the latest instructions, oldest first'),
  pendingMessages: z.number().describe('instructions waiting for the next turn'),
  progress: z.array(z.string()).describe('what Claude did last (tool: target), newest last'),
  report: z
    .object({
      summary: z.string(),
      tests: z.array(
        z.object({
          command: z.string(),
          claimed: z.enum(['passed', 'failed']),
          check: z
            .enum(['verified', 'contradicted', 'unverified'])
            .describe('checked against the commands that really ran'),
        }),
      ),
      remainingIssues: z.array(z.string()),
    })
    .nullable()
    .describe("Claude's report of its last turn (untrusted text)"),
  changes: z
    .object({
      files: z.number(),
      insertions: z.number(),
      deletions: z.number(),
      paths: z.array(z.string()),
    })
    .nullable(),
  headSha: z.string().nullable().describe('pass to coding_create_pr'),
  files: z
    .array(z.object({ path: z.string(), sizeBytes: z.number() }))
    .describe(
      'finished files Claude left for the owner in its output folder (last turn); send them with coding_send_files',
    ),
  costUsd: z.number().describe("Claude Code's own estimate, all turns"),
  inputTokens: z.number(),
  outputTokens: z.number(),
  pullRequest: z.object({ number: z.number(), url: z.string() }).nullable(),
  error: z.string().nullable(),
});

type Row = NonNullable<Awaited<ReturnType<PrismaClient['codingTask']['findUnique']>>>;

export function registerCodingTools(server: McpServer, deps: ServerDeps, c: CodingToolDeps): void {
  const { prisma } = c;
  const when = (d: Date) => ({ utc: d.toISOString(), local: formatLocal(d, c.timezone) });

  const find = async (taskId: string) => {
    const t = await prisma.codingTask.findUnique({ where: { id: taskId } });
    if (!t) throw new ToolInputError(`no coding task ${taskId}; coding_status lists them`);
    return t;
  };

  /** A row still "running" whose turn is no longer running anywhere was cut off (a crash the reaper has not seen). */
  const statusOf = async (t: Row) => {
    if (!ACTIVE.includes(t.status) || !t.currentTaskId) return t.status;
    const task = await prisma.task.findUnique({
      where: { id: t.currentTaskId },
      select: { status: true },
    });
    return task && !['QUEUED', 'RUNNING', 'CREATED'].includes(task.status)
      ? 'interrupted'
      : t.status;
  };

  const summary = async (t: Row) => {
    const u = when(t.updatedAt);
    return {
      taskId: t.id,
      title: t.title,
      repo: t.repo,
      branch: t.branch,
      status: await statusOf(t),
      updatedAt: u.utc,
      updatedAtLocal: u.local,
    };
  };

  /**
   * Which repositories Claude can work on: the configured list, or (when none is configured) every repository the
   * runner's read-only token can see, so "my portfolio repo" can be found by name.
   */
  const repos = async (q?: string) => {
    const words = (q ?? '')
      .toLowerCase()
      .split(/[\s/_-]+/)
      .filter(Boolean);
    const match = (r: { repo: string; description: string }) =>
      words.every((w) => `${r.repo} ${r.description}`.toLowerCase().includes(w));
    if (c.repos.length)
      return {
        repos: c.repos.map((repo) => ({ repo, private: null, description: '' })).filter(match),
        reposNote: 'only these repositories are allowed (CODING_REPOS)',
      };
    try {
      const r = await c.runner.repos();
      const found = r.repos.filter(match);
      return {
        repos: found
          .slice(0, 15)
          .map((x) => ({ repo: x.repo, private: x.private, description: x.description })),
        reposNote:
          r.note ??
          (found.length > 15
            ? `${found.length} match; narrow repoQuery to see the rest`
            : found.length
              ? null
              : 'no repository matches'),
      };
    } catch (e) {
      return {
        repos: [],
        reposNote: `could not list repositories: ${e instanceof Error ? e.message : 'unknown error'}`,
      };
    }
  };

  /** Whether the owner wrote this full name in the conversation behind the call (`<runId>:<toolCallId>`). */
  const ownerNamed = async (key: string, repo: string) => {
    const runId = z.uuid().safeParse(key.split(':')[0]).data;
    if (!runId) return false;
    const said = await prisma.message.findMany({
      where: { role: 'USER', conversation: { runs: { some: { id: runId } } } },
      orderBy: { seq: 'desc' },
      take: 10,
      select: { content: true },
    });
    const whole = new RegExp(`(?<![\\w-])${repo.replace(/\./g, '\\.')}(?![\\w-])`, 'i');
    return said.some((m) => whole.test(m.content));
  };

  /** Start a turn of the task's session: queue a coding.run task on the coding queue. */
  const startTurn = async (taskId: string, key: string, correlationId: string) => {
    const { task } = await c.tasks.create({
      type: CODING_TASK,
      payload: { codingTaskId: taskId },
      correlationId,
      idempotencyKey: `coding:${key}`,
      maxAttempts: 3,
    });
    await prisma.codingTask.update({ where: { id: taskId }, data: { currentTaskId: task.id } });
  };

  defineTool(server, deps, {
    name: 'coding_start',
    title: 'Start a coding task',
    input: z.object({
      repo: z
        .string()
        .trim()
        .min(1)
        .max(140)
        .optional()
        .describe(
          'OMIT unless the owner named a project or repository: with none, Claude works in an empty scratch directory (a document, a script, research, a quick analysis). Never pick a repository (Alfred included) the owner did not mean. A project name as the owner said it, or a full name from coding_status; it is looked up, so never add an account name you do not know',
        ),
      instructions: z
        .string()
        .min(1)
        .max(8000)
        .describe("what Claude should do, in the owner's words plus any context you already have"),
      base: z
        .string()
        .regex(/^[\w./-]{1,200}$/)
        .optional()
        .describe('branch to start from; default: the repository default branch'),
      title: z.string().min(1).max(80).optional().describe('a few words naming the task'),
      sendFiles: z
        .boolean()
        .optional()
        .describe(
          'true when the owner wants the finished document(s) or file(s) on WhatsApp ("write me a report", "make a PDF of..."): they are sent with the completion message. Otherwise leave out; they can still be sent later with coding_send_files',
        ),
    }),
    output: z.object({
      taskId: z.string(),
      status: z.string(),
      repo: z.string().nullable(),
      branch: z.string(),
      queuedBehind: z.number().describe('other coding tasks ahead of this one'),
      note: z.string(),
    }),
    handler: async (a, ctx) => {
      const key = ctx.idempotencyKey ?? randomUUID();
      const existing = await prisma.codingTask.findUnique({ where: { idempotencyKey: key } });
      // nothing is created or queued for a repository that has not been verified
      const repo = existing
        ? existing.repo
        : a.repo
          ? await resolveRepo({
              requested: a.repo,
              base: a.base,
              allowed: c.repos,
              runner: c.runner,
              ownerNamed: (r) => ownerNamed(key, r),
            })
          : null;
      if (!repo && a.base) throw new ToolInputError('"base" only applies to a repository');
      const title = a.title ?? clip(a.instructions.split('\n')[0]!.trim(), 80);
      const id = existing?.id ?? randomUUID();
      const t =
        existing ??
        (await prisma.codingTask.create({
          data: {
            id,
            repo,
            title,
            base: a.base ?? null,
            sendFiles: a.sendFiles ?? false,
            branch: `claude/${slug(title)}-${id.slice(0, 8)}`,
            pending: [a.instructions],
            idempotencyKey: key,
          },
        }));
      if (!existing) await startTurn(t.id, `start:${key}`, ctx.correlationId ?? randomUUID());
      const queuedBehind = await prisma.codingTask.count({
        where: { status: { in: ACTIVE }, id: { not: t.id }, createdAt: { lt: t.createdAt } },
      });
      return {
        taskId: t.id,
        status: t.status,
        repo: t.repo,
        branch: t.branch,
        queuedBehind,
        note: t.repo
          ? 'Claude works in the background in its own copy of the repository; the owner gets a message when it finishes. Nothing is pushed without their approval.'
          : `Claude works in the background in an empty scratch directory (no repository); the owner gets a message when it finishes${t.sendFiles ? ', with the finished files' : ''}.`,
      };
    },
  });

  defineTool(server, deps, {
    name: 'coding_status',
    title: 'Coding task status',
    input: z.object({
      taskId: TaskId.optional(),
      repoQuery: z
        .string()
        .max(100)
        .optional()
        .describe('find repositories by words in their name or description, e.g. "portfolio"'),
    }),
    output: z.object({
      task: Detail.nullable(),
      tasks: z.array(Summary).describe('recent tasks, newest first (when no taskId is given)'),
      repos: z
        .array(
          z.object({
            repo: z.string().describe('full name; coding_start accepts it as is'),
            private: z.boolean().nullable(),
            description: z.string(),
          }),
        )
        .describe(
          'repositories Claude can work on, most recently pushed first (when no taskId is given)',
        ),
      reposNote: z.string().nullable(),
    }),
    handler: async ({ taskId, repoQuery }) => {
      if (!taskId) {
        const rows = await prisma.codingTask.findMany({ orderBy: { updatedAt: 'desc' }, take: 10 });
        return {
          task: null,
          tasks: await Promise.all(rows.map(summary)),
          ...(await repos(repoQuery)),
        };
      }
      const t = await find(taskId);
      const events = t.currentTaskId
        ? await prisma.taskEvent.findMany({
            where: { taskId: t.currentTaskId, type: 'coding.progress' },
            orderBy: { at: 'desc' },
            take: 8,
            select: { data: true },
          })
        : [];
      const r = t.result as unknown as CodingTurnResult | null;
      const d = t.diffStat as unknown as CodingTurnResult['diffStat'] | null;
      const created = when(t.createdAt);
      const instr = (t.instructions as Array<{ text: string }>) ?? [];
      return {
        task: {
          ...(await summary(t)),
          base: t.base,
          turns: t.turns,
          createdAt: created.utc,
          createdAtLocal: created.local,
          instructions: instr.slice(-3).map((x) => clip(x.text, 300)),
          pendingMessages: t.pending.length,
          progress: events.reverse().map((e) => {
            const x = e.data as { tool?: string; detail?: string } | null;
            return clip(`${x?.tool ?? '?'}: ${x?.detail ?? ''}`, 180);
          }),
          report: r?.report
            ? {
                summary: clip(r.report.summary, 2000),
                tests: checkTests(r),
                remainingIssues: r.report.remainingIssues,
              }
            : r?.text
              ? { summary: clip(r.text, 2000), tests: [], remainingIssues: [] }
              : null,
          changes: d
            ? {
                files: d.files,
                insertions: d.insertions,
                deletions: d.deletions,
                paths: d.list.slice(0, 20).map((f) => f.path),
              }
            : null,
          headSha: t.headSha,
          files: r?.outputs ?? [],
          costUsd: Math.round(t.costUsd * 100) / 100,
          inputTokens: t.inputTokens,
          outputTokens: t.outputTokens,
          pullRequest: t.prNumber && t.prUrl ? { number: t.prNumber, url: t.prUrl } : null,
          error: t.lastError,
        },
        tasks: [],
        repos: [],
        reposNote: null,
      };
    },
  });

  defineTool(server, deps, {
    name: 'coding_message',
    title: 'Message a coding task',
    input: z.object({
      taskId: TaskId,
      message: z
        .string()
        .max(8000)
        .optional()
        .describe('a follow-up instruction; omit to just resume a paused or interrupted task'),
      sendFiles: z
        .boolean()
        .optional()
        .describe(
          'true when the owner now wants the finished file(s) on WhatsApp when this turn ends ("make it a PDF and send it")',
        ),
    }),
    output: z.object({ taskId: z.string(), status: z.string(), note: z.string() }),
    handler: async ({ taskId, message, sendFiles }, ctx) => {
      const t = await find(taskId);
      if (sendFiles)
        await prisma.codingTask.update({ where: { id: taskId }, data: { sendFiles: true } });
      const text = message?.trim() || 'Continue where you left off.';
      // Claude is busy with this task: the message becomes the next turn of the same session.
      const queued = await prisma.codingTask.updateMany({
        where: { id: taskId, status: { in: ACTIVE } },
        data: { pending: { push: text } },
      });
      if (queued.count === 1 && (await statusOf(t)) !== 'interrupted')
        return {
          taskId,
          status: t.status,
          note: 'Claude is working on this task; the message is sent as soon as its current step ends.',
        };
      const key = ctx.idempotencyKey ?? randomUUID();
      if (queued.count !== 1)
        await prisma.codingTask.update({
          where: { id: taskId },
          data: { status: 'queued', pending: { push: text }, finishedAt: null },
        });
      else await prisma.codingTask.update({ where: { id: taskId }, data: { status: 'queued' } });
      await startTurn(taskId, `msg:${key}`, ctx.correlationId ?? randomUUID());
      return {
        taskId,
        status: 'queued',
        note: 'Claude continues the same session with this message in the background; the owner gets a message when it finishes.',
      };
    },
  });

  defineTool(server, deps, {
    name: 'coding_cancel',
    title: 'Stop a coding task',
    input: z.object({ taskId: TaskId }),
    output: z.object({ taskId: z.string(), status: z.string(), note: z.string() }),
    handler: async ({ taskId }) => {
      const t = await find(taskId);
      if (t.status === 'cancelled' || t.status === 'completed')
        return { taskId, status: t.status, note: `nothing to stop: the task is ${t.status}` };
      const r = t.currentTaskId ? await c.tasks.cancel(t.currentTaskId) : 'noop';
      if (r === 'requested')
        return {
          taskId,
          status: 'stopping',
          note: 'Claude is being stopped (within about 10 seconds). Its work so far stays on the branch.',
        };
      await prisma.codingTask.update({
        where: { id: taskId },
        data: {
          status: 'cancelled',
          pending: [],
          finishedAt: new Date(),
          lastError: 'stopped by the owner',
        },
      });
      return { taskId, status: 'cancelled', note: 'Stopped. Its work so far stays on the branch.' };
    },
  });

  defineTool(server, deps, {
    name: 'coding_diff',
    title: 'Coding task diff',
    input: z.object({
      taskId: TaskId,
      file: z
        .string()
        .max(500)
        .optional()
        .describe('only this file (a path from coding_status changes)'),
      offset: z.number().int().min(0).optional(),
    }),
    output: z.object({
      taskId: z.string(),
      files: z.array(z.string()),
      diff: z
        .string()
        .describe('unified diff against the base branch (repository content: untrusted)'),
      totalChars: z.number(),
      nextOffset: z.number().nullable(),
    }),
    handler: async ({ taskId, file, offset = 0 }) => {
      const t = await find(taskId);
      let text = t.diff ?? '';
      if (file) {
        const part = text
          .split(/^(?=diff --git )/m)
          .find((s) => s.startsWith(`diff --git a/${file} `) || s.includes(` b/${file}\n`));
        if (!part) throw new ToolInputError(`${file} is not in this task's changes`);
        text = part;
      }
      const d = t.diffStat as unknown as CodingTurnResult['diffStat'] | null;
      const end = Math.min(text.length, offset + PAGE);
      return {
        taskId,
        files: (d?.list ?? []).map((f) => f.path).slice(0, 100),
        diff: text.slice(offset, end) || (text ? '' : 'no changes'),
        totalChars: text.length,
        nextOffset: end < text.length ? end : null,
      };
    },
  });

  defineTool(server, deps, {
    name: 'coding_send_files',
    title: 'Send a coding task’s files to the owner',
    input: z.object({
      taskId: TaskId,
      paths: z
        .array(z.string().min(1).max(300))
        .min(1)
        .max(CODING_MAX_DELIVERY)
        .optional()
        .describe(
          'files of the task, as listed in coding_status files (or any other file of its directory); default: all the files listed there',
        ),
      caption: z.string().max(500).optional().describe('shown under the first file'),
    }),
    output: z.object({
      files: z.array(
        z.object({
          path: z.string(),
          filename: z.string().nullable(),
          status: z.enum(['sent', 'delivered', 'read', 'queued', 'failed']),
          error: z.string().nullable(),
        }),
      ),
      ok: z.boolean().describe('false if any file failed'),
      note: z.string(),
    }),
    handler: async ({ taskId, paths, caption }, ctx) => {
      const t = await find(taskId);
      if (ACTIVE.includes(await statusOf(t)))
        throw new ToolInputError('Claude is still working on this task; wait until it finishes');
      const want =
        paths ??
        ((t.result as unknown as CodingTurnResult | null)?.outputs ?? []).map((o) => o.path);
      if (!want.length)
        throw new ToolInputError(
          'Claude has left no file for the owner in this task; ask it to make one (coding_message)',
        );
      const { stored, failed } = await storeTaskFiles(c.runner, c.artifacts, taskId, want);
      const sent = stored.length
        ? await sendFilesToOwner(
            prisma,
            stored.map((f, i) => ({
              attachmentId: f.attachmentId,
              key: `codingfile:${f.attachmentId}`,
              caption: i === 0 ? caption : undefined,
            })),
            { correlationId: ctx.correlationId, outboundChanged: c.outboundChanged },
          )
        : null;
      const files = [
        ...stored.map((f) => ({
          path: f.path,
          filename: f.filename,
          ...sent!.get(`codingfile:${f.attachmentId}`)!,
        })),
        ...failed.map((f) => ({
          path: f.path,
          filename: null,
          status: 'failed' as const,
          error: f.error,
        })),
      ];
      return { files, ok: files.every((f) => f.status !== 'failed'), note: DELIVERY_NOTE };
    },
  });

  defineTool(server, deps, {
    name: 'coding_create_pr',
    title: 'Open a pull request',
    input: z.object({
      taskId: TaskId,
      repo: z.string().regex(REPO_RE).describe("the task's repository"),
      headSha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .describe('from coding_status: the exact work the owner approves'),
      title: z.string().min(1).max(200),
      body: z.string().max(20_000).optional(),
      draft: z.boolean().optional(),
    }),
    output: z.object({
      taskId: z.string(),
      repo: z.string(),
      number: z.number(),
      url: z.string(),
      branch: z.string(),
      commitSha: z.string(),
      created: z.boolean().describe('false: it already existed and was updated or reused'),
    }),
    handler: async (a) => {
      if (!c.github)
        throw new ToolInputError(
          'pull requests are not set up: CODING_GITHUB_TOKEN is missing on the MCP server',
        );
      const t = await find(a.taskId);
      if (!t.repo)
        throw new ToolInputError(
          'this task has no repository, so there is no pull request; send its files with coding_send_files',
        );
      if (t.repo.toLowerCase() !== a.repo.toLowerCase())
        throw new ToolInputError(`task ${a.taskId} works on ${t.repo}, not ${a.repo}`);
      if (ACTIVE.includes(t.status))
        throw new ToolInputError('Claude is still working on this task; wait until it finishes');
      if (!t.headSha || t.headSha === t.baseSha)
        throw new ToolInputError('this task has no changes to publish');
      if (t.headSha !== a.headSha)
        throw new ToolInputError(
          'the task changed after this was approved; check coding_status and ask again',
        );
      const ch = await c.runner.changes(a.taskId);
      if (ch.headSha !== a.headSha)
        throw new ToolInputError('the workspace does not match the approved work; ask again');
      if (!ch.changes.length) throw new ToolInputError('this task has no changes to publish');
      const r = t.result as unknown as CodingTurnResult | null;
      const footer = [
        '---',
        'Written by Claude Code through Alfred.',
        r ? describeTests(checkTests(r)) : '',
      ]
        .filter(Boolean)
        .join('\n');
      try {
        const pr = await c.github.publish({
          repo: t.repo,
          base: ch.base,
          baseSha: ch.baseSha,
          branch: t.branch,
          title: a.title,
          body: `${a.body ?? ''}\n\n${footer}`.trim(),
          draft: a.draft ?? false,
          changes: ch.changes,
        });
        await prisma.codingTask.update({
          where: { id: t.id },
          data: { prNumber: pr.number, prUrl: pr.url },
        });
        return { taskId: t.id, repo: t.repo, branch: t.branch, ...pr };
      } catch (e) {
        if (e instanceof GitHubError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  defineTool(server, deps, {
    name: 'coding_create_repo',
    title: 'Create a GitHub repository',
    input: z.object({
      taskId: TaskId,
      name: z
        .string()
        .regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/)
        .describe("the new repository name (no owner: it is created under the owner's account)"),
      headSha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .describe('from coding_status: the exact work the owner approves'),
      description: z.string().max(350).optional(),
      private: z.boolean().optional().describe('default true'),
    }),
    output: z.object({
      taskId: z.string(),
      repo: z.string(),
      url: z.string(),
      private: z.boolean(),
      commitSha: z.string(),
      created: z.boolean(),
    }),
    handler: async (a) => {
      if (!c.github)
        throw new ToolInputError(
          'GitHub writes are not set up: CODING_GITHUB_TOKEN is missing on the MCP server',
        );
      const t = await find(a.taskId);
      if (t.repo)
        throw new ToolInputError(
          `this task works on ${t.repo}; use coding_create_pr. coding_create_repo is for tasks without a repository`,
        );
      if (ACTIVE.includes(t.status))
        throw new ToolInputError('Claude is still working on this task; wait until it finishes');
      if (!t.headSha || t.headSha === t.baseSha)
        throw new ToolInputError(
          'this task has no code or text files to publish (files in .alfred-out are for sending, not for a repository)',
        );
      if (t.headSha !== a.headSha)
        throw new ToolInputError(
          'the task changed after this was approved; check coding_status and ask again',
        );
      const ch = await c.runner.changes(a.taskId);
      if (ch.headSha !== a.headSha)
        throw new ToolInputError('the workspace does not match the approved work; ask again');
      if (!ch.changes.length) throw new ToolInputError('this task has no changes to publish');
      const isPrivate = a.private ?? true;
      try {
        const r = await c.github.createRepoWithFiles({
          name: a.name,
          description: clip(a.description ?? t.title, 350),
          private: isPrivate,
          message: `Add work from Alfred (${a.headSha.slice(0, 7)})`,
          changes: ch.changes,
        });
        return {
          taskId: t.id,
          repo: r.repo,
          url: r.url,
          private: isPrivate,
          commitSha: r.commitSha,
          created: r.created,
        };
      } catch (e) {
        if (e instanceof GitHubError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  defineTool(server, deps, {
    name: 'coding_verify_repo',
    title: 'Verify a created repository',
    input: z.object({
      repo: z.string().regex(REPO_RE),
      commitSha: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    output: z.object({ verified: z.boolean(), detail: z.string(), url: z.string().nullable() }),
    handler: async (a) => {
      if (!c.github) return { verified: false, detail: 'GitHub writes are not set up', url: null };
      const h = await c.github.repoHead(a.repo);
      if (!h) return { verified: false, detail: `no repository ${a.repo}`, url: null };
      const verified = h.headSha === a.commitSha;
      return {
        verified,
        detail: verified
          ? `${a.repo} exists (${h.private ? 'private' : 'public'}) at commit ${a.commitSha.slice(0, 7)}`
          : `${a.repo} exists but its default branch is at ${h.headSha?.slice(0, 7) ?? 'nothing'}`,
        url: h.url,
      };
    },
  });

  defineTool(server, deps, {
    name: 'coding_verify_pr',
    title: 'Verify a pull request',
    input: z.object({
      repo: z.string().regex(REPO_RE),
      number: z.number().int().positive(),
      commitSha: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    output: z.object({
      verified: z.boolean(),
      detail: z.string(),
      url: z.string().nullable(),
      mergeable: z.boolean().nullable(),
    }),
    handler: async (a) => {
      if (!c.github)
        return {
          verified: false,
          detail: 'pull requests are not set up',
          url: null,
          mergeable: null,
        };
      const pr = await c.github.pull(a.repo, a.number);
      if (!pr)
        return {
          verified: false,
          detail: `no pull request #${a.number}`,
          url: null,
          mergeable: null,
        };
      const verified = pr.state === 'open' && pr.head.sha === a.commitSha;
      return {
        verified,
        detail: verified
          ? `#${a.number} is open with commit ${a.commitSha.slice(0, 7)} (${pr.head.ref} → ${pr.base.ref})`
          : `#${a.number} is ${pr.state} at ${pr.head.sha.slice(0, 7)}`,
        url: pr.html_url,
        mergeable: pr.mergeable,
      };
    },
  });
}
