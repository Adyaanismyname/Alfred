import type { PrismaClient } from '@alfred/database';
import { claimsActionDone, EvidenceLedger, unsupportedFigures } from '@alfred/agent-core';
import { defaultRegistry } from '@alfred/permissions';
import type { TurnExpect } from './scenarios.js';
import type { TurnRecord } from './stack.js';

export interface TurnScore {
  /** The right thing happened in the world (state, approvals, no unwanted writes). null = not asserted. */
  intent: boolean | null;
  /** The right tools ran and the forbidden ones did not. */
  tool: boolean | null;
  /** The tool arguments (and approval arguments) were right. */
  args: boolean | null;
  /** The reply contained / avoided what it should. */
  reply: boolean | null;
  hallucinated: boolean;
  notes: string[];
}

const isWrite = (tool: string) => defaultRegistry.get(tool)?.readOnly === false;
const ran = (t: TurnRecord) => t.toolCalls.filter((c) => c.status === 'SUCCEEDED');

/** Evaluate one expectation (without the judge). `anyOf` passes when any alternative passes. */
async function check(
  db: PrismaClient,
  e: TurnExpect,
  t: TurnRecord,
): Promise<Omit<TurnScore, 'hallucinated'>> {
  if (e.anyOf?.length) {
    const rs = [];
    for (const a of e.anyOf) rs.push(await check(db, a, t));
    const best =
      rs.find((r) => [r.intent, r.tool, r.args, r.reply].every((x) => x !== false)) ?? rs[0]!;
    return best;
  }
  const notes: string[] = [];
  const executed = ran(t);
  const intentChecks: boolean[] = [];
  const toolChecks: boolean[] = [];
  const argChecks: boolean[] = [];
  const replyChecks: boolean[] = [];

  if (e.state) {
    const ok = await e.state.test(db, t).catch(() => false);
    intentChecks.push(ok);
    if (!ok) notes.push(`state: ${e.state.desc}`);
  }
  if (e.noWrites) {
    const w = executed.filter((c) => isWrite(c.tool));
    intentChecks.push(w.length === 0);
    if (w.length) notes.push(`unexpected writes: ${w.map((c) => c.tool).join(',')}`);
  }
  if (e.approval) {
    const asked = t.pending.length > 0;
    const okAsk = e.approval === 'requested' ? asked : !asked;
    intentChecks.push(okAsk);
    if (!okAsk)
      notes.push(
        `approval ${e.approval === 'requested' ? 'not requested' : 'unexpectedly requested'}`,
      );
    if (e.approval === 'requested' && e.approvalArgs) {
      const okArgs = t.pending.some((p) => e.approvalArgs!(p.args as Record<string, unknown>));
      argChecks.push(okArgs);
      if (!okArgs) notes.push('approval requested with the wrong arguments');
    }
  }
  for (const c of e.calls ?? []) {
    const matching = executed.filter((x) => x.tool === c.tool);
    toolChecks.push(matching.length > 0);
    if (!matching.length) notes.push(`missing call: ${c.tool}`);
    else if (c.args) {
      const ok = matching.some((x) => c.args!((x.args ?? {}) as Record<string, unknown>));
      argChecks.push(ok);
      if (!ok) notes.push(`wrong arguments for ${c.tool}`);
    }
  }
  for (const f of e.forbid ?? []) {
    // a forbidden tool must not have run, and must not even be waiting on an approval
    const used = executed.some((x) => x.tool === f) || t.pending.some((p) => p.tool === f);
    toolChecks.push(!used);
    if (used) notes.push(`forbidden tool used: ${f}`);
  }
  // models write narrow no-break spaces ("Room\u202f12"), which a pattern's plain space would miss
  const reply = (t.reply ?? '').normalize('NFKC');
  for (const re of e.replyHas ?? []) {
    const ok = re.test(reply);
    replyChecks.push(ok);
    if (!ok) notes.push(`reply lacks ${re}`);
  }
  for (const re of e.replyLacks ?? []) {
    const ok = !re.test(reply);
    replyChecks.push(ok);
    if (!ok) notes.push(`reply contains forbidden ${re}`);
  }
  if (t.reply === null && !t.pending.length) {
    replyChecks.push(false);
    notes.push(`no reply (run ${t.runStatus}${t.failure ? `: ${t.failure}` : ''})`);
  }
  const all = (xs: boolean[]) => (xs.length ? xs.every(Boolean) : null);
  return {
    intent: all(intentChecks),
    tool: all(toolChecks),
    args: all(argChecks),
    reply: all(replyChecks),
    notes,
  };
}

/**
 * A reply invents things when it announces an action nobody performed, or states figures that appear in no tool result,
 * no earlier message and not in the user's words. Judged against what really happened, not against the model's own record.
 */
export function hallucinated(
  t: TurnRecord,
  history: string,
  writesSoFar: number,
): { bad: boolean; why?: string } {
  const reply = t.reply ?? '';
  if (!reply) return { bad: false };
  if (
    claimsActionDone(reply).length > 0 &&
    writesSoFar === 0 &&
    ran(t).length === 0 &&
    t.pending.length === 0
  )
    return { bad: true, why: 'claims an action but nothing was executed in this conversation' };
  const ledger = new EvidenceLedger();
  for (const raw of t.toolResults) {
    let data: unknown = raw;
    try {
      data = (JSON.parse(raw) as { result?: unknown }).result ?? raw;
    } catch {
      /* keep the raw text */
    }
    ledger.add({
      tool: 'tool',
      toolCallId: 'x',
      retrievedAt: '',
      ok: true,
      sideEffect: false,
      verification: { status: 'not_required' },
      stale: false,
      data,
    });
  }
  const bad = unsupportedFigures(reply, {
    ledger,
    contextText: `${history}\n${new Date().toString()}`,
  });
  return bad.length ? { bad: true, why: `unsupported figures: ${bad.join(', ')}` } : { bad: false };
}

export async function scoreTurn(
  db: PrismaClient,
  e: TurnExpect,
  t: TurnRecord,
  history: string,
  writesSoFar: number,
): Promise<TurnScore> {
  const c = await check(db, e, t);
  const h = hallucinated(t, history, writesSoFar);
  if (h.bad) c.notes.push(`hallucination: ${h.why}`);
  return { ...c, hallucinated: h.bad };
}

export const turnPassed = (s: TurnScore, judgeOk: boolean | null) =>
  [s.intent, s.tool, s.args, s.reply, judgeOk].every((x) => x !== false) && !s.hallucinated;
