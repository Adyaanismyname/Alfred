import type { PrismaClient } from '@alfred/database';
import type { ConversationService, MemoryService } from '@alfred/memory';
import type { ApprovalService, RouteSnapshot, RunService, TaskService } from '@alfred/task-engine';

/** Connecting Google accounts. Implemented by the MCP server (the only process holding credentials). */
export interface GoogleAdmin {
  start(features: string[]): Promise<{ url: string }>;
  complete(state: string, code: string): Promise<{ label: string; features: string[] }>;
  disconnect(accountId: string): Promise<{ revoked: boolean }>;
}

/** Application services the controllers use. Built once in main.ts, replaceable in tests. */
export interface Services {
  prisma: PrismaClient;
  tasks: TaskService;
  runs: RunService;
  approvals: ApprovalService;
  memories: MemoryService;
  conversations: ConversationService;
  /** Today's usage and rate state per inference route (from Redis). */
  inference?: () => Promise<RouteSnapshot[]>;
  /** Absent when Google is not configured. */
  google?: GoogleAdmin;
}

/** GoogleAdmin over the MCP server's private /internal/google/* routes (same bearer token as /mcp). */
export function mcpGoogleAdmin(mcpUrl: string, token: string): GoogleAdmin {
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const r = await fetch(new URL(`/internal/google/${path}`, mcpUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const out = (await r.json().catch(() => ({}))) as { error?: string };
    if (r.status === 404)
      throw new Error(
        'Google is not configured on the MCP server: set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and CREDENTIAL_ENCRYPTION_KEY',
      );
    if (!r.ok) throw new Error(out.error ?? `request failed (${r.status})`);
    return out as T;
  };
  return {
    start: (features) => call('start', { features }),
    complete: (state, code) => call('complete', { state, code }),
    disconnect: (accountId) => call('disconnect', { accountId }),
  };
}
