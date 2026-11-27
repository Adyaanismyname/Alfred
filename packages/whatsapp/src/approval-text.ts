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

export function describeApproval(a: ApprovalView, now = new Date()): string {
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
    `I need your OK before I do this: *${a.tool.replace(/_/g, ' ')}*${a.account && a.account !== 'none' ? ` (${a.account})` : ''}`,
    ...lines,
    ...(a.preview ? [`   preview: ${clip(show(a.preview), 300)}`] : []),
    `Reply "yes" to go ahead or "no" to cancel. This request expires in ${left}.`,
  ].join('\n');
}
