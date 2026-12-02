import type { CodingStreamEvent, CodingTurnResult } from '@alfred/contracts';
import type { Prisma, PrismaClient } from '@alfred/database';
import type { ArtifactStore, NotificationService } from '@alfred/integrations';
import {
  codingNotice,
  storeTaskFiles,
  type CodingRunner,
  type CodingStatus,
} from '@alfred/integrations/coding';
import type { Logger } from '@alfred/observability';
import type { TaskHandler } from '@alfred/task-engine';

export interface CodingHandlerDeps {
  prisma: PrismaClient;
  runner: CodingRunner;
  notifications: Pick<NotificationService, 'notify'>;
  /** Where finished files are kept until WhatsApp has sent them. */
  artifacts: Pick<ArtifactStore, 'put'>;
  budgetUsd: number;
  maxTurns: number;
  timeoutMs: number;
  log?: Logger;
}

/** Progress lines kept per turn (each is one tool call: which tool, on what). */
const MAX_PROGRESS = 300;

/**
 * Runs a coding task's pending instructions as Claude Code turns in the isolated runner. The task's state lives in
 * `coding_tasks`; this handler only moves it forward. Instructions that arrive while Claude works are sent as the
 * next turn of the same session, before the task is reported done. Nothing here can push or merge: publishing is a
 * separate, approved tool call.
 */
export function createCodingHandler(d: CodingHandlerDeps): TaskHandler {
  const { prisma } = d;

  /** Take every waiting instruction atomically (a follow-up arriving now lands in the next take). */
  const takePending = async (id: string) => {
    const rows = await prisma.$queryRaw<Array<{ pending: string[] }>>`
      UPDATE coding_tasks c SET pending = '{}', status = 'running', "updatedAt" = now()
      FROM (SELECT id, pending FROM coding_tasks WHERE id = ${id}::uuid FOR UPDATE) o
      WHERE c.id = o.id RETURNING o.pending`;
    return rows[0]?.pending ?? [];
  };

  const settle = async (
    id: string,
    status: CodingStatus,
    data: Prisma.CodingTaskUpdateManyMutationInput = {},
  ) => {
    const final = status !== 'running' && status !== 'queued';
    await prisma.codingTask.update({
      where: { id },
      data: { ...data, status, ...(final ? { finishedAt: new Date() } : {}) },
    });
  };

  /** One notice per turn task and outcome (`run` is the coding.run task: a resumed task gets new notices). */
  const notify = async (id: string, run: string, r?: CodingTurnResult | null) => {
    const t = await prisma.codingTask.findUniqueOrThrow({ where: { id } });
    // The owner asked for the files: copy what Claude left in its output folder into the file store now, and let the
    // notice carry them (the WhatsApp channel sends them right after it, whenever it is released). A refused file is
    // named in the notice; a failure here never costs the owner the notice itself.
    const files =
      t.sendFiles && t.status === 'completed' && r?.outputs?.length
        ? await storeTaskFiles(
            d.runner,
            d.artifacts,
            id,
            r.outputs.map((o) => o.path),
          ).catch((e) => {
            d.log?.warn({ codingTaskId: id, err: String(e) }, 'could not store coding files');
            return {
              stored: [],
              failed: [{ path: 'the files', error: 'Alfred could not copy them' }],
            };
          })
        : null;
    const n = codingNotice(
      { ...t, status: t.status as CodingStatus },
      r,
      files ? { sent: files.stored.length, failed: files.failed } : undefined,
    );
    await d.notifications.notify({
      kind: 'coding',
      dedupeKey: `coding:${id}:${run}:${t.status}`,
      title: n.title,
      body: n.body,
      data: {
        codingTaskId: id,
        status: t.status,
        ...(files?.stored.length ? { attachmentIds: files.stored.map((f) => f.attachmentId) } : {}),
      },
      urgent: false,
    });
  };

  return {
    timeoutMs: d.timeoutMs,
    async run(ctx) {
      const id = (ctx.task.payload as { codingTaskId?: string }).codingTaskId;
      if (!id) return { status: 'failed', error: 'no coding task id', retryable: false };
      const t = await prisma.codingTask.findUnique({ where: { id } });
      if (!t) return { status: 'failed', error: 'unknown coding task', retryable: false };
      if (t.status === 'cancelled')
        return { status: 'succeeded', result: { skipped: 'cancelled' } };
      // A second attempt of a turn that was running means its worker or the runner died mid-turn. Claude's
      // session is kept, but going on by itself would spend money unasked: the owner decides.
      if (t.status === 'running') {
        await settle(id, 'interrupted', {
          lastError: 'Alfred restarted while Claude was working',
        });
        await notify(id, ctx.task.id);
        return { status: 'succeeded', result: { interrupted: true } };
      }
      await prisma.codingTask.update({ where: { id }, data: { currentTaskId: ctx.task.id } });

      for (;;) {
        const prompts = await takePending(id);
        const cur = await prisma.codingTask.findUniqueOrThrow({ where: { id } });
        if (!prompts.length) {
          // Nothing to send (a duplicate delivery after the work was taken): leave the task as it was.
          await settle(
            id,
            cur.turns ? 'completed' : 'failed',
            cur.turns ? {} : { lastError: 'no instructions' },
          );
          return { status: 'succeeded', result: { idle: true } };
        }
        const at = new Date().toISOString();
        await prisma.codingTask.update({
          where: { id },
          data: {
            instructions: [
              ...((cur.instructions as Array<{ text: string; at: string }>) ?? []),
              ...prompts.map((text) => ({ text, at })),
            ],
            lastError: null,
            finishedAt: null,
          },
        });

        let result: CodingTurnResult | undefined;
        let failure: Extract<CodingStreamEvent, { type: 'error' }> | undefined;
        let progress = 0;
        try {
          for await (const e of d.runner.turn(
            {
              taskId: id,
              repo: cur.repo,
              base: cur.base,
              branch: cur.branch,
              sessionId: cur.sessionId,
              prompt:
                prompts.length === 1
                  ? prompts[0]!
                  : prompts.map((p, i) => `Instruction ${i + 1}: ${p}`).join('\n\n'),
              budgetUsd: d.budgetUsd,
              maxTurns: d.maxTurns,
            },
            ctx.signal,
          )) {
            if (e.type === 'workspace')
              await prisma.codingTask.update({
                where: { id },
                data: { base: e.base, baseSha: e.baseSha },
              });
            // Stored at once: a session that survives a crash can be resumed.
            else if (e.type === 'session')
              await prisma.codingTask.update({ where: { id }, data: { sessionId: e.sessionId } });
            else if (e.type === 'progress') {
              if (++progress <= MAX_PROGRESS)
                await ctx.event('coding.progress', { tool: e.tool, detail: e.detail });
            } else if (e.type === 'result') result = e;
            else failure = e;
          }
        } catch (e) {
          if (!ctx.signal.aborted)
            d.log?.warn({ codingTaskId: id, err: String(e) }, 'coding turn stream broke');
        }

        if (ctx.signal.aborted) {
          const why = String(ctx.signal.reason);
          if (why === 'lost') return { status: 'cancelled' }; // another worker owns the task now
          if (why === 'cancel') {
            await settle(id, 'cancelled', { pending: [], lastError: 'stopped by the owner' });
            return { status: 'cancelled' };
          }
          await settle(id, 'interrupted', {
            lastError: `stopped after ${Math.round(d.timeoutMs / 60_000)} minutes (CODING_TIMEOUT_MINUTES)`,
          });
          await notify(id, ctx.task.id);
          return { status: 'succeeded', result: { interrupted: 'timeout' } };
        }

        if (failure?.code === 'busy') {
          // Put the instructions back and try again later (another turn holds the runner).
          await prisma.codingTask.update({
            where: { id },
            data: { pending: { set: [...prompts, ...(await takePending(id))] }, status: 'queued' },
          });
          return { status: 'failed', error: 'coding runner busy', retryable: true };
        }
        if (!result) {
          await settle(id, failure ? 'failed' : 'interrupted', {
            lastError:
              failure?.message ??
              'the coding runner stopped mid-turn (a restart, or it ran out of memory)',
          });
          await notify(id, ctx.task.id);
          return { status: 'succeeded', result: { error: failure?.code ?? 'stream_ended' } };
        }

        const turn = cur.turns + 1;
        const stored = { ...result, diff: undefined };
        const status: CodingStatus =
          result.outcome === 'success'
            ? 'completed'
            : result.outcome === 'error'
              ? 'failed'
              : 'waiting';
        await prisma.codingTask.update({
          where: { id },
          data: {
            sessionId: result.sessionId ?? cur.sessionId,
            turns: turn,
            result: stored as unknown as Prisma.InputJsonValue,
            diffStat: result.diffStat as unknown as Prisma.InputJsonValue,
            diff: result.diffTruncated
              ? `${result.diff}\n[... diff cut off at 400 kB ...]`
              : result.diff,
            headSha: result.headSha,
            costUsd: { increment: result.usage.costUsd },
            inputTokens: { increment: result.usage.inputTokens },
            outputTokens: { increment: result.usage.outputTokens },
            lastError:
              result.errorKind === 'auth'
                ? `Claude could not sign in (${result.error ?? 'authentication failed'}): check the coding runner's credential`
                : result.errorKind === 'billing'
                  ? `the Claude account cannot be billed (${result.error ?? 'billing error'})`
                  : result.error,
          },
        });
        // Done only if nothing new arrived meanwhile; otherwise the follow-up runs now, in the same session.
        const closed = await prisma.codingTask.updateMany({
          where: { id, pending: { isEmpty: true } },
          data: { status, finishedAt: new Date() },
        });
        if (closed.count === 1 || status === 'failed') {
          if (closed.count !== 1) await settle(id, 'failed');
          await notify(id, ctx.task.id, result);
          return {
            status: 'succeeded',
            result: { codingTaskId: id, outcome: result.outcome, turn },
          };
        }
      }
    },
  };
}
