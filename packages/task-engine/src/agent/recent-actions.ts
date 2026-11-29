import { listRecentActions, type PrismaClient } from '@alfred/database';
import type { ToolPolicyRegistry } from '@alfred/permissions';
import { formatLocal } from '@alfred/toolkit';

const clip = (v: unknown, n: number) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/**
 * Context for the model: the actions Alfred itself took recently (anything that changes state), with the ids and
 * results needed to refer back to them. Read-only lookups are left out; they can be repeated.
 */
export async function recentActionsContext(
  prisma: PrismaClient,
  registry: ToolPolicyRegistry,
  timezone: string,
  o: { hours?: number; limit?: number; maxChars?: number } = {},
): Promise<string> {
  const writes = registry
    .all()
    .filter((p) => !p.readOnly && p.risk !== 'restricted')
    .map((p) => p.name);
  const rows = await listRecentActions(prisma, {
    tools: writes,
    sinceHours: o.hours ?? 24,
    limit: o.limit ?? 12,
  });
  // every request carries this, so the newest actions are kept up to a size, not a count
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const line = `- ${formatLocal(r.at, timezone)} ${r.tool} ${clip(r.args, 120)} -> ${r.status.toLowerCase()}${r.result !== undefined ? ` ${clip(r.result, 160)}` : ''}`;
    if (lines.length && used + line.length > (o.maxChars ?? 2_400)) break;
    used += line.length;
    lines.push(line);
  }
  if (!lines.length) return '';
  return [
    'RECENT ACTIONS you took (newest first). Use these, with their ids, to resolve references like "that", "undo it", "the one you just cancelled" or "do the same again":',
    ...lines,
  ].join('\n');
}
