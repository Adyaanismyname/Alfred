/**
 * What the owner reads when asked to approve an action. Built by code from the exact arguments that will be
 * executed, never from the model's paraphrase: you approve what will happen, not what the model says will happen.
 */
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

const FIELD_ORDER = [
  'account',
  'to',
  'cc',
  'bcc',
  'recipient',
  'recipients',
  'subject',
  'title',
  'summary',
  'start',
  'end',
  'when',
  'location',
  'attendees',
  'repo',
  'branch',
  'path',
  'command',
  'url',
  'name',
  'body',
  'text',
  'message',
  'note',
];

function show(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(show).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export interface ApprovalView {
  tool: string;
  account: string;
  args: unknown;
  preview?: unknown;
  expiresAt: Date;
}

const list = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** An email send or schedule shows the draft itself (from the preview tool), not ids and hashes. */
function describeEmail(a: ApprovalView, tz: string): string | undefined {
  const args = (a.args ?? {}) as Record<string, unknown>;
  const p = (a.preview ?? {}) as Record<string, unknown>;
  if (typeof p.subject !== 'string' || typeof p.body !== 'string') return undefined;
  let when = '';
  if (a.tool === 'gmail_schedule_draft') {
    const at = typeof args.sendAt === 'string' ? new Date(args.sendAt) : null;
    if (!at || Number.isNaN(at.getTime())) return undefined;
    when = ` on ${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: tz }).format(at)}`;
  }
  const from = typeof p.account === 'string' ? ` from ${p.account}` : '';
  const changed = typeof p.contentHash === 'string' && p.contentHash !== args.contentHash;
  const files = (Array.isArray(p.attachments) ? p.attachments : []).flatMap((f) => {
    const x = f as { filename?: unknown; size?: unknown };
    if (typeof x.filename !== 'string') return [];
    const kb = typeof x.size === 'number' ? Math.max(1, Math.round(x.size / 1024)) : null;
    return [
      kb === null
        ? x.filename
        : kb >= 1024
          ? `${x.filename} (${(kb / 1024).toFixed(1)} MB)`
          : `${x.filename} (${kb} KB)`,
    ];
  });
  return [
    `Want me to send this email${from}${when}?`,
    '',
    `To: ${list(p.to).join(', ')}`,
    ...(list(p.cc).length ? [`Cc: ${list(p.cc).join(', ')}`] : []),
    ...(list(p.bcc).length ? [`Bcc: ${list(p.bcc).join(', ')}`] : []),
    `Subject: ${p.subject || '(no subject)'}`,
    ...(files.length ? [`Attached: ${files.join(', ')}`] : []),
    '',
    clip(p.body, 1500),
    '',
    changed
      ? 'Heads up: this draft changed after I wrote it, so sending would be refused. Say no and ask me again.'
      : 'Say yes to send it or no to scrap it.',
  ].join('\n');
}

/** A pull request shows what will be published (from coding_status), not a task id and a commit hash. */
function describePullRequest(a: ApprovalView): string | undefined {
  const args = (a.args ?? {}) as Record<string, unknown>;
  const t = ((a.preview ?? {}) as { task?: Record<string, unknown> | null }).task;
  if (!t || typeof args.title !== 'string' || typeof args.repo !== 'string') return undefined;
  const ch = t.changes as {
    files?: number;
    insertions?: number;
    deletions?: number;
    paths?: string[];
  } | null;
  const tests = (
    (t.report as { tests?: Array<{ command: string; claimed: string; check: string }> } | null)
      ?.tests ?? []
  ).slice(0, 3);
  return [
    `Want me to push Claude's work to ${args.repo} and open a pull request?`,
    '',
    `Title: ${clip(args.title, 200)}`,
    `Branch: ${String(t.branch)} → ${typeof t.base === 'string' ? t.base : 'the default branch'}`,
    ch?.files
      ? `Changes: ${ch.files} file${ch.files === 1 ? '' : 's'} (+${ch.insertions ?? 0} −${ch.deletions ?? 0}): ${clip((ch.paths ?? []).join(', '), 300)}`
      : 'Changes: none recorded',
    ...(tests.length
      ? [
          `Tests: ${tests
            .map(
              (x) =>
                `${clip(x.command, 60)} ${x.claimed}${x.check === 'verified' ? ' (checked)' : ' (not checked)'}`,
            )
            .join('; ')}`,
        ]
      : []),
    '',
    t.headSha !== args.headSha
      ? 'Heads up: Claude changed the work after this was prepared, so it would be refused. Say no and ask me again.'
      : 'Say yes to push it and open the PR, or no to leave it.',
  ].join('\n');
}

/** One line naming what an approval is about, for choosing between several. Never ids or hashes. */
export function briefApproval(a: ApprovalView): string {
  const args = (a.args ?? {}) as Record<string, unknown>;
  const p = (a.preview ?? {}) as Record<string, unknown>;
  const label = a.tool.replace(/_/g, ' ');
  if (a.tool === 'gmail_send_draft' || a.tool === 'gmail_schedule_draft') {
    const to = list(p.to).join(', ');
    const subject = typeof p.subject === 'string' ? p.subject : '';
    return to || subject
      ? `${a.tool === 'gmail_schedule_draft' ? 'schedule' : 'send'} email to ${to || '?'}: "${clip(subject || '(no subject)', 60)}"`
      : `${label}${a.account && a.account !== 'none' ? ` (${a.account})` : ''}`;
  }
  if (a.tool === 'coding_create_pr' && typeof args.repo === 'string')
    return `open a pull request on ${args.repo}${typeof args.title === 'string' ? `: "${clip(args.title, 60)}"` : ''}`;
  if (a.tool === 'coding_create_repo' && typeof args.name === 'string')
    return `create ${args.private === false ? 'public' : 'private'} GitHub repository ${args.name}`;
  if (a.tool === 'whatsapp_send_message' && typeof args.to === 'string')
    return `WhatsApp to ${args.to}${typeof args.text === 'string' ? `: "${clip(args.text, 50)}"` : ''}`;
  return `${label}${a.account && a.account !== 'none' ? ` (${a.account})` : ''}`;
}

function describeNewRepo(a: ApprovalView): string | undefined {
  const args = (a.args ?? {}) as Record<string, unknown>;
  const t = ((a.preview ?? {}) as { task?: Record<string, unknown> | null }).task;
  if (typeof args.name !== 'string') return undefined;
  const ch = t?.changes as { files?: number; paths?: string[] } | null | undefined;
  return [
    `Want me to create a ${args.private === false ? 'PUBLIC' : 'private'} GitHub repository "${args.name}" and put Claude's work in it?`,
    '',
    ch?.files
      ? `Files: ${ch.files} (${clip((ch.paths ?? []).join(', '), 300)})`
      : 'Files: none recorded',
    '',
    'Say yes to create it or no to scrap it.',
  ].join('\n');
}

export function describeApproval(a: ApprovalView, now = new Date(), tz = 'UTC'): string {
  if (a.tool === 'coding_create_repo') {
    const repo = describeNewRepo(a);
    if (repo) return repo;
  }
  if (a.tool === 'coding_create_pr') {
    const pr = describePullRequest(a);
    if (pr) return pr;
  }
  if (a.tool === 'gmail_send_draft' || a.tool === 'gmail_schedule_draft') {
    const email = describeEmail(a, tz);
    if (email) return email;
  }
  const a0 = (a.args && typeof a.args === 'object' ? a.args : {}) as Record<string, unknown>;
  if (
    a.tool === 'whatsapp_send_message' &&
    typeof a0.to === 'string' &&
    typeof a0.text === 'string'
  )
    return `Want me to send this to ${a0.to}?\n\n"${clip(a0.text, 500)}"\n\nSay yes to send it or no to scrap it.`;
  if (a.tool === 'cli_execute_write' && typeof a0.program === 'string' && Array.isArray(a0.args)) {
    // The exact command line that will run, so the owner approves precisely that.
    const q = (x: unknown) => {
      const t = String(x);
      return /^[\w@%+=:,./-]+$/.test(t) ? t : `"${t.replace(/(["\\$`])/g, '\\$1')}"`;
    };
    const line = clip([a0.program, ...a0.args].map(q).join(' '), 900);
    return `Want me to run this on ${a0.program === 'gh' ? 'GitHub' : a0.program}?\n\n${line}\n\nSay yes to run it or no to cancel.`;
  }
  const args = (a.args && typeof a.args === 'object' ? a.args : {}) as Record<string, unknown>;
  const keys = [
    ...FIELD_ORDER.filter((k) => k in args),
    ...Object.keys(args)
      .filter((k) => !FIELD_ORDER.includes(k))
      .sort(),
  ].slice(0, 8);
  const lines = keys
    .map(
      (k) =>
        [
          k,
          clip(
            show(args[k]).replace(/\s+/g, ' ').trim(),
            k === 'body' || k === 'text' || k === 'message' ? 300 : 140,
          ),
        ] as const,
    )
    .filter(([, v]) => v)
    .map(([k, v]) => `   ${k}: ${v}`);
  const mins = Math.max(1, Math.round((a.expiresAt.getTime() - now.getTime()) / 60_000));
  const left = mins >= 120 ? `${Math.round(mins / 60)} hours` : `${mins} minutes`;
  return [
    `Quick check before I go ahead: *${a.tool.replace(/_/g, ' ')}*${a.account && a.account !== 'none' ? ` (${a.account})` : ''}`,
    ...lines,
    ...(a.preview ? [`   preview: ${clip(show(a.preview), 300)}`] : []),
    `Just say yes to go ahead or no to cancel. (This expires in ${left}.)`,
  ].join('\n');
}
