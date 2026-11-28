import type { ToolGateway } from '@alfred/agent-core';
import type { TaskHandler } from '@alfred/task-engine';

export const LMS_SYNC_TASK = 'lms.sync';

/**
 * Background LMS sync as a queued task. The worker never touches LMS credentials: it asks the MCP server (which
 * alone holds them) to run the sync through its `lms_refresh` tool. Read-only, so a re-run after a crash is safe;
 * a failed slot is not retried (the next slot comes soon enough and the LMS is not hammered).
 */
export function createLmsSyncHandler(tools: Pick<ToolGateway, 'callTool'>): TaskHandler {
  return {
    timeoutMs: 300_000,
    async run(ctx) {
      const r = await tools.callTool({
        name: 'lms_refresh',
        args: { scope: 'all' },
        correlationId: ctx.task.correlationId,
        timeoutMs: 290_000,
        signal: ctx.signal,
      });
      let raw = r.data;
      if (typeof raw === 'string')
        try {
          raw = JSON.parse(raw);
        } catch {
          raw = { message: raw };
        }
      const d = (raw ?? {}) as {
        ok?: boolean;
        partial?: boolean;
        changes?: number;
        error?: string | null;
        message?: string;
      };
      if (r.isError)
        return {
          status: 'failed',
          error: String(d.message ?? 'lms_refresh failed').slice(0, 300),
          retryable: false,
        };
      if (d.error)
        return { status: 'failed', error: String(d.error).slice(0, 300), retryable: false };
      return {
        status: 'succeeded',
        result: { ok: d.ok ?? false, partial: d.partial ?? false, changes: d.changes ?? 0 },
      };
    },
  };
}
