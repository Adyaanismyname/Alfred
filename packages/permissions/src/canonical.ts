import { createHash } from 'node:crypto';

/** Deterministic JSON: object keys sorted recursively, `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, sortDeep(x)]),
    );
  }
  return v;
}

/** The one place the target account is derived; used by the agent AND the MCP server. */
export function accountFor(
  policy: { accountArg?: string | undefined },
  args: Record<string, unknown>,
): string {
  const v = policy.accountArg ? args[policy.accountArg] : undefined;
  return typeof v === 'string' && v ? v : 'default';
}

/** Hash that an approval is bound to: tool + account + exact arguments. */
export function actionHash(a: { tool: string; account: string; args: unknown }): string {
  return createHash('sha256').update(canonicalJson(a)).digest('hex');
}
