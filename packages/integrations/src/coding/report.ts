import type { CodingDiffStat, CodingTurnResult } from '@alfred/contracts';

export type CodingStatus =
  'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'cancelled';

/** What Claude says it tested, checked against the shell commands that really ran in that turn. */
export type CheckedTest = {
  command: string;
  claimed: 'passed' | 'failed';
  /** verified: a matching command ran with that outcome; contradicted: it ran with the other; unverified: no such command ran */
  check: 'verified' | 'contradicted' | 'unverified';
};

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export function checkTests(r: Pick<CodingTurnResult, 'report' | 'commands'>): CheckedTest[] {
  return (r.report?.tests ?? []).map((t) => {
    const want = norm(t.command);
    // The last run of that command counts (a fix-and-rerun ends with the rerun).
    const ran = [...r.commands].reverse().find((c) => {
      const got = norm(c.command);
      return want.length > 0 && (got === want || got.includes(want));
    });
    return {
      command: t.command,
      claimed: t.passed ? 'passed' : 'failed',
      check: !ran ? 'unverified' : ran.ok === t.passed ? 'verified' : 'contradicted',
    };
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function describeChanges(d: CodingDiffStat | null | undefined, max = 5): string {
  if (!d?.files) return 'No code changes.';
  const names = d.list.slice(0, max).map((f) => f.path);
  const more = d.files > max ? ` and ${d.files - max} more` : '';
  return `Changed ${d.files} file${d.files === 1 ? '' : 's'} (+${d.insertions} −${d.deletions}): ${names.join(', ')}${more}.`;
}

export function describeTests(tests: CheckedTest[]): string {
  if (!tests.length) return 'Tests: none reported.';
  return `Tests: ${tests
    .slice(0, 4)
    .map((t) =>
      t.check === 'verified'
        ? `${clip(t.command, 80)} ${t.claimed} (checked)`
        : t.check === 'contradicted'
          ? `${clip(t.command, 80)} reported ${t.claimed} but really ${t.claimed === 'passed' ? 'failed' : 'passed'}`
          : `${clip(t.command, 80)} reported ${t.claimed}, not seen in the run`,
    )
    .join('; ')}.`;
}

/**
 * The owner's message when a turn ends. Built by code from the execution record: the status, what changed and
 * which test results were checked come from the runner, not from Claude's own description.
 */
export function codingNotice(
  t: {
    title: string;
    repo: string;
    branch: string;
    status: CodingStatus;
    lastError?: string | null;
  },
  r?: CodingTurnResult | null,
): { title: string; body: string } {
  const where = `${t.repo}, branch ${t.branch}`;
  const usage = r
    ? `${r.usage.turns} steps, about $${r.usage.costUsd.toFixed(2)}, ${Math.max(1, Math.round(r.usage.durationMs / 60_000))} min.`
    : '';
  const lines: string[] = [];
  if (t.status === 'completed' && r) {
    lines.push(where);
    lines.push(clip(r.report?.summary ?? r.text ?? 'Claude finished without a summary.', 700));
    lines.push(describeChanges(r.diffStat));
    lines.push(describeTests(checkTests(r)));
    const open = r.report?.remainingIssues ?? [];
    if (open.length) lines.push(`Still open: ${clip(open.join('; '), 300)}`);
    lines.push(usage);
    lines.push(
      r.diffStat.files
        ? 'Next: look at the diff, ask for more changes, or open a pull request.'
        : 'Next: ask a follow-up, or give it something to change.',
    );
    return { title: `Claude finished: ${clip(t.title, 80)}`, body: lines.join('\n') };
  }
  const why = t.lastError ?? 'it stopped';
  lines.push(where);
  if (t.status === 'waiting') {
    lines.push(`Claude paused: ${why}.`);
    if (r) lines.push(describeChanges(r.diffStat), usage);
    lines.push('Say continue to let it go on, or give it new instructions.');
    return { title: `Claude paused: ${clip(t.title, 80)}`, body: lines.join('\n') };
  }
  if (t.status === 'interrupted') {
    lines.push(`Claude was interrupted: ${why}. Its work so far is kept.`);
    lines.push('Say continue to resume it.');
    return { title: `Claude stopped: ${clip(t.title, 80)}`, body: lines.join('\n') };
  }
  lines.push(`Claude could not finish: ${why}.`);
  if (r) lines.push(describeChanges(r.diffStat));
  return { title: `Claude failed: ${clip(t.title, 80)}`, body: lines.join('\n') };
}
