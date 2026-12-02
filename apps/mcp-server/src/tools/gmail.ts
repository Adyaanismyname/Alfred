import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  wakeable,
  type IntegrationAccount,
  type PrismaClient,
  type ScheduledEmail,
  type Wakeable,
} from '@alfred/database';
import {
  AccountError,
  ArtifactError,
  type AccountService,
  type ArtifactStore,
  type NotificationService,
} from '@alfred/integrations';
import {
  attachmentsOf,
  buildRaw,
  draftHash,
  extractText,
  GmailApiError,
  parseDraftContent,
  parseMeta,
  type Address,
  type GmailApi,
  type GoogleFeature,
  type RawMessage,
} from '@alfred/integrations/google';
import type { Logger } from '@alfred/observability';
import { retireApprovals, TaskService } from '@alfred/task-engine';
import { formatLocal } from '@alfred/toolkit';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';

export interface GmailToolDeps {
  prisma: PrismaClient;
  accounts: AccountService;
  /** A Gmail client acting as the given (connected) account. */
  gmail: (accountId: string) => GmailApi;
  timezone: string;
  /** Where downloaded attachments are kept (bytes never reach the model). */
  artifacts: ArtifactStore;
}

const MAX_FILES = 10;

const BODY_CHARS = 20_000;
const THREAD_BODY_CHARS = 6_000;
const MAX_SCHEDULE_DAYS = 90;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const addr = (a: Address) => (a.name ? `${a.name} <${a.address}>` : a.address);
const AddressList = z.array(z.string().min(3).max(320)).max(20);

/** Account + feature check up front, with a reason the model can relay instead of an opaque API error. */
async function accountFor(
  d: GmailToolDeps,
  label: string | undefined,
  feature: GoogleFeature,
): Promise<IntegrationAccount> {
  let a: IntegrationAccount;
  try {
    a = await d.accounts.resolve('GOOGLE', label);
  } catch (e) {
    if (e instanceof AccountError) throw new ToolInputError(e.message);
    throw e;
  }
  const features = ((a.config as { features?: string[] } | null)?.features ?? []) as string[];
  if (!features.includes(feature))
    throw new ToolInputError(
      `${a.label} was connected without the ${feature.replace('_', ' ')} permission; reconnect it with that permission enabled`,
    );
  return a;
}

/** A Gmail error a caller can act on goes back to the model; anything else is an internal failure. */
async function gmailCall<T>(p: Promise<T>, notFound: string): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof GmailApiError) {
      if (e.status === 404) throw new ToolInputError(notFound);
      if (e.status === 401 || e.status === 403)
        throw new ToolInputError(
          'Google refused access to this account; if it keeps happening, reconnect it',
        );
      if (e.status === 429) throw new ToolInputError('Gmail is rate-limiting; try again shortly');
      if (e.status === 400) throw new ToolInputError(e.message);
    }
    throw e;
  }
}

function metaView(m: RawMessage, tz: string) {
  const x = parseMeta(m);
  return {
    id: x.id,
    threadId: x.threadId,
    from: addr(x.from),
    to: x.to.map(addr),
    subject: x.subject,
    date: x.date.toISOString(),
    dateLocal: formatLocal(x.date, tz),
    snippet: x.snippet,
    unread: x.unread,
    hasAttachments: x.hasAttachments,
    // Gmail's own signals, as hints for the model to judge importance (it decides, not these).
    gmailImportant: x.labelIds.includes('IMPORTANT'),
    gmailCategory: (CATEGORIES.find((c) => x.labelIds.includes(`CATEGORY_${c.toUpperCase()}`)) ??
      'primary') as (typeof CATEGORIES)[number],
    bulk: x.hasListUnsubscribe,
  };
}

const CATEGORIES = ['primary', 'updates', 'promotions', 'social', 'forums'] as const;

const AttachmentOut = z.object({
  part: z.string().describe('pass to gmail_get_attachments'),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  inline: z.boolean().describe('an image embedded in the body (logo, signature)'),
});
const attachmentView = (a: ReturnType<typeof attachmentsOf>[number]) => ({
  part: a.part,
  filename: a.filename,
  mimeType: a.mimeType,
  size: a.size,
  inline: a.inline,
});

const MetaOut = z.object({
  id: z.string(),
  threadId: z.string(),
  from: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  date: z.string(),
  dateLocal: z.string(),
  snippet: z.string(),
  unread: z.boolean(),
  hasAttachments: z.boolean(),
  gmailImportant: z.boolean().describe("Gmail's own importance guess"),
  gmailCategory: z.enum(CATEGORIES).describe('Gmail inbox tab'),
  bulk: z.boolean().describe('Sent to a mailing list (has an unsubscribe header)'),
});

const Replaced = z
  .object({
    draftId: z.string(),
    deleted: z.boolean().describe('false: Gmail would not delete it (it may still be in Drafts)'),
    approvalsClosed: z.number().describe('pending send approvals for it that were withdrawn'),
  })
  .nullable()
  .describe('the earlier draft this one replaced, null when none');

const DraftOut = z.object({
  account: z.string(),
  draftId: z.string(),
  contentHash: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  subject: z.string(),
  body: z.string(),
  threadId: z.string().nullable(),
  attachments: z.array(z.object({ filename: z.string(), mimeType: z.string(), size: z.number() })),
});

function draftView(account: string, draft: { id: string; message: RawMessage }) {
  const c = parseDraftContent(draft.message);
  return {
    account,
    draftId: draft.id,
    contentHash: draftHash(c),
    to: c.to,
    cc: c.cc,
    bcc: c.bcc,
    subject: c.subject,
    body: clip(c.body, BODY_CHARS),
    threadId: c.threadId ?? null,
    attachments: c.attachments ?? [],
  };
}

/** The approved hash must still describe the draft as Gmail stores it right now. */
async function approvedDraft(api: GmailApi, draftId: string, contentHash: string) {
  const draft = await gmailCall(api.getDraft(draftId), `no draft ${draftId}; nothing was sent`);
  const content = parseDraftContent(draft.message);
  if (draftHash(content) !== contentHash)
    throw new ToolInputError(
      'the draft changed after it was approved, so nothing was sent; show the owner the new version and ask again',
    );
  return content;
}

function scheduledView(r: ScheduledEmail, tz: string) {
  return {
    scheduledId: r.id,
    draftId: r.draftId,
    to: r.to,
    subject: r.subject,
    status: r.status,
    sendAt: r.sendAt.toISOString(),
    sendAtLocal: formatLocal(r.sendAt, tz),
    sentAt: r.sentAt?.toISOString() ?? null,
    sentAtLocal: r.sentAt ? formatLocal(r.sentAt, tz) : null,
    error: r.error,
  };
}
const ScheduledOut = z.object({
  scheduledId: z.string(),
  draftId: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  status: z.string(),
  sendAt: z.string(),
  sendAtLocal: z.string(),
  sentAt: z.string().nullable(),
  sentAtLocal: z.string().nullable(),
  error: z.string().nullable(),
});

const account = z
  .string()
  .max(320)
  .optional()
  .describe(
    'the account label (its email address); omit when only one Google account is connected',
  );

export function registerGmailTools(server: McpServer, deps: ServerDeps, d: GmailToolDeps): void {
  const tz = d.timezone;
  const tasks = new TaskService(d.prisma);

  defineTool(server, deps, {
    name: 'integration_list_accounts',
    title: 'Connected accounts',
    input: z.object({}),
    output: z.object({
      accounts: z.array(
        z.object({
          label: z.string(),
          provider: z.string(),
          status: z.string(),
          problem: z.string().nullable(),
          connectedAt: z.string(),
          connectedAtLocal: z.string(),
        }),
      ),
    }),
    handler: async () => ({
      accounts: (await d.accounts.list()).map((a) => ({
        label: a.label,
        provider: a.provider,
        status: a.status,
        problem: a.authError,
        connectedAt: a.connectedAt.toISOString(),
        connectedAtLocal: formatLocal(a.connectedAt, tz),
      })),
    }),
  });

  const search = async (label: string | undefined, q: string, limit: number) => {
    const a = await accountFor(d, label, 'gmail_read');
    const api = d.gmail(a.id);
    const ids = await gmailCall(api.listMessageIds(q, limit), 'no such mailbox');
    // Messages deleted between the list and the fetch are simply left out.
    const msgs = await Promise.all(
      ids.map((id) => api.getMessage(id, 'metadata').catch(() => null)),
    );
    const messages = msgs.flatMap((m) => (m ? [metaView(m, tz)] : []));
    return { account: a.label, count: messages.length, messages };
  };
  const ListOut = z.object({ account: z.string(), count: z.number(), messages: z.array(MetaOut) });

  defineTool(server, deps, {
    name: 'gmail_search_messages',
    title: 'Search Gmail',
    input: z.object({
      account,
      query: z.string().min(1).max(500).describe('Gmail search syntax'),
      limit: z.number().int().min(1).max(25).default(10),
    }),
    output: ListOut,
    handler: ({ account: label, query, limit }) => search(label, query, limit),
  });

  defineTool(server, deps, {
    name: 'gmail_list_unread',
    title: 'Unread emails',
    input: z.object({ account, limit: z.number().int().min(1).max(25).default(10) }),
    output: ListOut,
    handler: ({ account: label, limit }) => search(label, 'is:unread in:inbox', limit),
  });

  defineTool(server, deps, {
    name: 'gmail_read_message',
    title: 'Read an email',
    input: z.object({ account, messageId: z.string().min(1).max(100) }),
    output: MetaOut.extend({
      account: z.string(),
      cc: z.array(z.string()),
      body: z.string(),
      truncated: z.boolean(),
      attachments: z.array(AttachmentOut),
    }),
    handler: async ({ account: label, messageId }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const m = await gmailCall(
        d.gmail(a.id).getMessage(messageId, 'full'),
        `no message ${messageId}`,
      );
      const body = extractText(m.payload);
      return {
        account: a.label,
        ...metaView(m, tz),
        cc: parseMeta(m).cc.map(addr),
        body: clip(body, BODY_CHARS),
        truncated: body.length > BODY_CHARS,
        attachments: attachmentsOf(m.payload).map(attachmentView),
      };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_list_attachments',
    title: 'List the files attached to emails',
    input: z.object({
      account,
      messageIds: z.array(z.string().min(1).max(100)).min(1).max(MAX_FILES),
    }),
    output: z.object({
      account: z.string(),
      messages: z.array(
        z.object({
          messageId: z.string(),
          from: z.string(),
          subject: z.string(),
          date: z.string(),
          dateLocal: z.string(),
          attachments: z.array(AttachmentOut),
        }),
      ),
      notFound: z.array(z.string()),
    }),
    handler: async ({ account: label, messageIds }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const api = d.gmail(a.id);
      const found = await Promise.all(
        [...new Set(messageIds)].map(async (id) => {
          try {
            return await gmailCall(api.getMessage(id, 'full'), id);
          } catch (e) {
            if (e instanceof ToolInputError && e.message === id) return id; // 404: listed as not found
            throw e;
          }
        }),
      );
      return {
        account: a.label,
        messages: found.flatMap((m) => {
          if (typeof m === 'string') return [];
          const x = parseMeta(m);
          return [
            {
              messageId: m.id,
              from: addr(x.from),
              subject: x.subject,
              date: x.date.toISOString(),
              dateLocal: formatLocal(x.date, tz),
              attachments: attachmentsOf(m.payload).map(attachmentView),
            },
          ];
        }),
        notFound: found.filter((m): m is string => typeof m === 'string'),
      };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_get_attachments',
    title: 'Download email attachments into Alfred’s file storage',
    input: z.object({
      account,
      messageId: z.string().min(1).max(100),
      parts: z
        .array(z.string().min(1).max(40))
        .min(1)
        .max(MAX_FILES)
        .optional()
        .describe(
          'which attachments (part from gmail_list_attachments); omit for every attached file',
        ),
    }),
    output: z.object({
      account: z.string(),
      messageId: z.string(),
      subject: z.string(),
      files: z.array(
        z.object({
          id: z.string().describe('artifact id for artifact_send / attachment_read'),
          part: z.string(),
          filename: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          readable: z.boolean().describe('its text can be read with attachment_read'),
        }),
      ),
      skipped: z.array(z.object({ part: z.string(), filename: z.string(), reason: z.string() })),
    }),
    handler: async ({ account: label, messageId, parts }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const api = d.gmail(a.id);
      const m = await gmailCall(api.getMessage(messageId, 'full'), `no message ${messageId}`);
      const all = attachmentsOf(m.payload);
      const unknown = (parts ?? []).filter((p) => !all.some((x) => x.part === p));
      if (unknown.length)
        throw new ToolInputError(
          `no attachment part ${unknown.join(', ')} in this email; its parts are: ${all.map((x) => `${x.part} (${x.filename})`).join(', ') || 'none'}`,
        );
      const wanted = parts
        ? all.filter((x) => parts.includes(x.part))
        : all.filter((x) => !x.inline);
      if (!wanted.length) throw new ToolInputError('this email has no attached files');
      const files = [];
      const skipped = [];
      // One at a time: bounded memory, and a quota decision per file.
      for (const att of wanted.slice(0, MAX_FILES)) {
        const ref = `${m.id}/${att.part}`;
        try {
          let stored = await d.artifacts.findSource('gmail', ref);
          if (!stored) {
            d.artifacts.assertSize(att.size);
            const b64 = att.attachmentId
              ? (await gmailCall(api.getAttachment(m.id, att.attachmentId), 'attachment vanished'))
                  .data
              : att.data;
            if (!b64) throw new ArtifactError('Gmail returned no content for it');
            stored = await d.artifacts.put({
              direction: 'IN',
              source: 'gmail',
              sourceRef: ref,
              filename: att.filename,
              mimeType: att.mimeType,
              data: Buffer.from(b64, 'base64url'),
              extract: true,
            });
          }
          files.push({
            id: stored.id,
            part: att.part,
            filename: stored.filename,
            mimeType: stored.mimeType,
            sizeBytes: stored.sizeBytes,
            readable: stored.text !== null,
          });
        } catch (e) {
          if (!(e instanceof ArtifactError) && !(e instanceof ToolInputError)) throw e;
          skipped.push({ part: att.part, filename: att.filename, reason: e.message });
        }
      }
      for (const att of wanted.slice(MAX_FILES))
        skipped.push({
          part: att.part,
          filename: att.filename,
          reason: `only ${MAX_FILES} per call`,
        });
      return { account: a.label, messageId: m.id, subject: parseMeta(m).subject, files, skipped };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_read_thread',
    title: 'Read an email thread',
    input: z.object({ account, threadId: z.string().min(1).max(100) }),
    output: z.object({
      account: z.string(),
      threadId: z.string(),
      messages: z.array(MetaOut.extend({ body: z.string(), truncated: z.boolean() })),
    }),
    handler: async ({ account: label, threadId }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const t = await gmailCall(d.gmail(a.id).getThread(threadId), `no thread ${threadId}`);
      // newest last; keep the most recent 10 so a long thread stays within the response limit
      const messages = (t.messages ?? []).slice(-10).map((m) => {
        const body = extractText(m.payload);
        return {
          ...metaView(m, tz),
          body: clip(body, THREAD_BODY_CHARS),
          truncated: body.length > THREAD_BODY_CHARS,
        };
      });
      return { account: a.label, threadId: t.id, messages };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_get_draft',
    title: 'Show a draft',
    input: z.object({ account, draftId: z.string().min(1).max(100) }),
    output: DraftOut,
    handler: async ({ account: label, draftId }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const draft = await gmailCall(d.gmail(a.id).getDraft(draftId), `no draft ${draftId}`);
      return draftView(a.label, draft);
    },
  });

  /** Stored files (artifacts) to attach. Their bytes go from Postgres to Gmail, never through the model. */
  const loadFiles = async (ids: string[] | undefined) => {
    if (!ids?.length) return undefined;
    const unique = [...new Set(ids)];
    const rows = await d.prisma.attachment.findMany({
      where: { id: { in: unique } },
      select: { id: true, filename: true, mimeType: true, data: true },
    });
    const missing = unique.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length)
      throw new ToolInputError(
        `no stored file with id ${missing.join(', ')}; find it with attachment_list (no draft was written)`,
      );
    return unique.map((id) => {
      const r = rows.find((x) => x.id === id)!;
      return { filename: r.filename, mimeType: r.mimeType, data: new Uint8Array(r.data) };
    });
  };

  /**
   * Whether Alfred may replace or delete this draft: only one it wrote itself, and not while a scheduled email is
   * waiting to send it (that send would fail at its time; cancel the schedule first).
   */
  const assertReplaceable = async (a: IntegrationAccount, draftId: string) => {
    const mine = await d.prisma.alfredDraft.findUnique({
      where: { accountId_draftId: { accountId: a.id, draftId } },
    });
    if (!mine)
      throw new ToolInputError(
        `${draftId} is not a draft Alfred wrote, so nothing was replaced or deleted`,
      );
    const scheduled = await d.prisma.scheduledEmail.findFirst({
      where: { accountId: a.id, draftId, status: { in: ['PENDING', 'SENDING'] } },
    });
    if (scheduled)
      throw new ToolInputError(
        `that draft is scheduled to be sent (scheduledId ${scheduled.id}); cancel the schedule first (gmail_cancel_scheduled), then ask again. Nothing was changed`,
      );
  };

  /** Delete the draft in Gmail and withdraw every pending question about sending it. A draft already gone is fine. */
  const retireDraft = async (a: IntegrationAccount, draftId: string, reason: string) => {
    let deleted = true;
    try {
      await d.gmail(a.id).deleteDraft(draftId);
    } catch (e) {
      if (!(e instanceof GmailApiError && e.status === 404)) deleted = false;
    }
    if (deleted) await d.prisma.alfredDraft.deleteMany({ where: { accountId: a.id, draftId } });
    // Even when Gmail refused: the owner must not be asked to send a draft that was meant to be superseded.
    const approvalsClosed = await retireApprovals(
      d.prisma,
      tasks,
      {
        tool: { in: ['gmail_send_draft', 'gmail_schedule_draft'] },
        args: { path: ['draftId'], equals: draftId },
      },
      reason,
    );
    return { draftId, deleted, approvalsClosed };
  };

  /**
   * Create, then read back: the hash is computed from the draft as Gmail stored it, like at send time. With
   * `replaces`, the earlier draft goes only after the new one exists, so a failure never leaves the owner with none.
   */
  const createDraft = async (
    a: IntegrationAccount,
    m: Parameters<typeof buildRaw>[0],
    replaces?: string,
  ): Promise<z.infer<typeof DraftOut> & { replaced: z.infer<typeof Replaced> }> => {
    if (replaces) await assertReplaceable(a, replaces);
    let raw: string;
    try {
      raw = buildRaw(m);
    } catch (e) {
      throw new ToolInputError(e instanceof Error ? e.message : 'invalid draft');
    }
    const api = d.gmail(a.id);
    const made = await gmailCall(
      api.createDraft(raw, m.threadId ?? undefined, { upload: Boolean(m.files?.length) }),
      'no such thread',
    );
    await d.prisma.alfredDraft.create({ data: { accountId: a.id, draftId: made.id } });
    const view = draftView(a.label, await api.getDraft(made.id));
    return {
      ...view,
      replaced: replaces
        ? await retireDraft(a, replaces, 'the draft was replaced by a new version')
        : null,
    };
  };
  const replacesDraftId = z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "when the owner asks to CHANGE a draft you already wrote, pass that draft's draftId: the new one is written and the old one is deleted (and its pending send question withdrawn). Never leave the old draft behind",
    );
  const attachmentIds = z
    .array(z.string().uuid())
    .max(10)
    .optional()
    .describe(
      'stored files to attach: artifact ids from attachment_list, gmail_get_attachments, lms_read_document',
    );

  defineTool(server, deps, {
    name: 'gmail_create_draft',
    title: 'Write an email draft',
    input: z.object({
      account,
      to: AddressList.min(1),
      cc: AddressList.default([]),
      bcc: AddressList.default([]),
      subject: z.string().max(300),
      body: z.string().min(1).max(50_000),
      attachmentIds,
      replacesDraftId,
    }),
    output: DraftOut.extend({ replaced: Replaced }),
    handler: async ({ account: label, attachmentIds: ids, replacesDraftId: replaces, ...m }) => {
      const a = await accountFor(d, label, 'gmail_compose');
      return createDraft(a, { ...m, files: await loadFiles(ids) }, replaces);
    },
  });

  defineTool(server, deps, {
    name: 'gmail_create_reply_draft',
    title: 'Write a reply draft',
    input: z.object({
      account,
      messageId: z.string().min(1).max(100).describe('the message being answered'),
      body: z.string().min(1).max(50_000),
      replyAll: z.boolean().default(false),
      attachmentIds,
      replacesDraftId,
    }),
    output: DraftOut.extend({ replaced: Replaced }),
    handler: async ({
      account: label,
      messageId,
      body,
      replyAll,
      attachmentIds: ids,
      replacesDraftId: replaces,
    }) => {
      const a = await accountFor(d, label, 'gmail_compose');
      const files = await loadFiles(ids);
      const m = await gmailCall(
        d.gmail(a.id).getMessage(messageId, 'full'),
        `no message ${messageId}`,
      );
      const x = parseMeta(m);
      const me = a.label.toLowerCase();
      const sender = (x.replyTo ?? x.from).address;
      // answering one of the owner's own sent messages goes to its recipients, not back to the owner
      const to = sender === me ? x.to.map((p) => p.address) : [sender];
      const cc = replyAll
        ? [...x.to, ...x.cc].map((p) => p.address).filter((p) => p !== me && !to.includes(p))
        : [];
      const subject = /^re:/i.test(x.subject) ? x.subject : `Re: ${x.subject}`;
      return createDraft(
        a,
        {
          to,
          cc,
          bcc: [],
          subject: subject.slice(0, 300),
          body,
          threadId: x.threadId,
          inReplyTo: x.messageIdHeader,
          references: [x.references, x.messageIdHeader].filter(Boolean).join(' ') || null,
          files,
        },
        replaces,
      );
    },
  });

  defineTool(server, deps, {
    name: 'gmail_delete_draft',
    title: 'Delete a draft',
    input: z.object({ account, draftId: z.string().min(1).max(100) }),
    output: z.object({
      account: z.string(),
      draftId: z.string(),
      deleted: z.boolean().describe('false: Gmail would not delete it (it may still be in Drafts)'),
      approvalsClosed: z.number().describe('pending send approvals for it that were withdrawn'),
    }),
    handler: async ({ account: label, draftId }) => {
      const a = await accountFor(d, label, 'gmail_compose');
      await assertReplaceable(a, draftId);
      const r = await retireDraft(a, draftId, 'the draft was deleted');
      return { account: a.label, ...r };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_send_draft',
    title: 'Send a draft',
    input: z.object({
      account,
      draftId: z.string().min(1).max(100),
      contentHash: z.string().length(64),
    }),
    output: z.object({
      account: z.string(),
      draftId: z.string(),
      messageId: z.string(),
      threadId: z.string(),
      sentAt: z.string(),
      sentAtLocal: z.string(),
      to: z.array(z.string()),
      subject: z.string(),
    }),
    handler: async ({ account: label, draftId, contentHash }) => {
      const a = await accountFor(d, label, 'gmail_compose');
      const api = d.gmail(a.id);
      const { to, subject } = await approvedDraft(api, draftId, contentHash);
      let sent: Awaited<ReturnType<GmailApi['sendDraft']>>;
      try {
        sent = await api.sendDraft(draftId);
      } catch (e) {
        if (e instanceof GmailApiError && e.status >= 400 && e.status < 500)
          throw new ToolInputError(`Gmail refused to send it (${e.message}); nothing was sent`);
        // timeout, network error or a Gmail 5xx: it may have gone out
        throw new ToolInputError(
          'Gmail did not confirm the send, so the email may or may not have gone out. Do not send it again; ask the owner to check their Sent folder.',
        );
      }
      const now = new Date();
      return {
        account: a.label,
        draftId,
        messageId: sent.id,
        threadId: sent.threadId,
        sentAt: now.toISOString(),
        sentAtLocal: formatLocal(now, tz),
        to,
        subject,
      };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_verify_sent',
    title: 'Verify an email was sent',
    input: z.object({
      account,
      draftId: z.string().min(1).max(100),
      contentHash: z.string().length(64),
      messageId: z.string().min(1).max(100),
    }),
    output: z.object({ verified: z.boolean(), detail: z.string() }),
    handler: async ({ account: label, draftId, contentHash, messageId }) => {
      const a = await accountFor(d, label, 'gmail_read');
      const api = d.gmail(a.id);
      const m = await api.getMessage(messageId, 'full').catch((e: unknown) => {
        if (e instanceof GmailApiError && e.status === 404) return null;
        throw e;
      });
      if (!m) return { verified: false, detail: 'the sent message does not exist' };
      if (!(m.labelIds ?? []).includes('SENT'))
        return { verified: false, detail: 'the message is not in Sent' };
      if (draftHash(parseDraftContent(m)) !== contentHash)
        return { verified: false, detail: 'the sent message differs from the approved draft' };
      const draftLeft = await api.getDraft(draftId).then(
        () => true,
        (e: unknown) => !(e instanceof GmailApiError && e.status === 404),
      );
      if (draftLeft) return { verified: false, detail: 'the draft is still in Drafts' };
      return { verified: true, detail: 'in Sent with the approved content' };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_schedule_draft',
    title: 'Schedule a draft to be sent later',
    input: z.object({
      account,
      draftId: z.string().min(1).max(100),
      contentHash: z.string().length(64),
      sendAt: z.iso
        .datetime({ offset: true })
        .describe('when to send, ISO 8601 with an offset, e.g. 2026-12-01T09:00:00+05:00'),
    }),
    output: ScheduledOut.extend({ account: z.string() }),
    handler: async ({ account: label, draftId, contentHash, sendAt }) => {
      const at = new Date(sendAt);
      const now = Date.now();
      if (at.getTime() < now + 60_000)
        throw new ToolInputError(
          'sendAt must be at least a minute from now; to send now use gmail_send_draft',
        );
      if (at.getTime() > now + MAX_SCHEDULE_DAYS * 86_400_000)
        throw new ToolInputError(`sendAt must be within ${MAX_SCHEDULE_DAYS} days`);
      const a = await accountFor(d, label, 'gmail_compose');
      const content = await approvedDraft(d.gmail(a.id), draftId, contentHash);
      const already = await d.prisma.scheduledEmail.findFirst({
        where: { accountId: a.id, draftId, status: { in: ['PENDING', 'SENDING'] } },
      });
      if (already)
        throw new ToolInputError(
          `that draft is already scheduled for ${formatLocal(already.sendAt, tz)} (scheduledId ${already.id}); cancel it first to change the time`,
        );
      const row = await d.prisma.scheduledEmail.create({
        data: {
          accountId: a.id,
          draftId,
          contentHash,
          sendAt: at,
          to: [...content.to, ...content.cc, ...content.bcc],
          subject: content.subject.slice(0, 300),
        },
      });
      return { account: a.label, ...scheduledView(row, tz) };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_verify_scheduled',
    title: 'Verify an email is scheduled',
    input: z.object({ scheduledId: z.string().uuid() }),
    output: z.object({ verified: z.boolean(), detail: z.string() }),
    handler: async ({ scheduledId }) => {
      const r = await d.prisma.scheduledEmail.findUnique({ where: { id: scheduledId } });
      if (!r) return { verified: false, detail: 'no such scheduled email' };
      return r.status === 'PENDING'
        ? { verified: true, detail: `queued for ${formatLocal(r.sendAt, tz)}` }
        : { verified: false, detail: `status is ${r.status.toLowerCase()}` };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_list_scheduled',
    title: 'Scheduled emails',
    input: z.object({
      include: z
        .enum(['pending', 'all'])
        .default('pending')
        .describe('"all" adds ones sent, cancelled or failed in the last 7 days'),
    }),
    output: z.object({ count: z.number(), scheduled: z.array(ScheduledOut) }),
    handler: async ({ include }) => {
      const rows = await d.prisma.scheduledEmail.findMany({
        where:
          include === 'pending'
            ? { status: { in: ['PENDING', 'SENDING'] } }
            : {
                OR: [
                  { status: { in: ['PENDING', 'SENDING'] } },
                  { updatedAt: { gt: new Date(Date.now() - 7 * 86_400_000) } },
                ],
              },
        orderBy: { sendAt: 'asc' },
        take: 50,
      });
      return { count: rows.length, scheduled: rows.map((r) => scheduledView(r, tz)) };
    },
  });

  defineTool(server, deps, {
    name: 'gmail_cancel_scheduled',
    title: 'Cancel a scheduled email',
    input: z.object({ scheduledId: z.string().uuid() }),
    output: z.object({ cancelled: z.boolean(), scheduled: ScheduledOut }),
    handler: async ({ scheduledId }) => {
      const r = await d.prisma.scheduledEmail.updateMany({
        where: { id: scheduledId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
      const row = await d.prisma.scheduledEmail.findUnique({ where: { id: scheduledId } });
      if (!row) throw new ToolInputError(`no scheduled email ${scheduledId}`);
      if (r.count !== 1)
        throw new ToolInputError(
          `it can no longer be cancelled: its status is ${row.status.toLowerCase()}`,
        );
      return { cancelled: true, scheduled: scheduledView(row, tz) };
    },
  });
}

/**
 * Sends scheduled emails when they are due. Each one is claimed (PENDING -> SENDING) before anything happens, re-checked
 * against the approved content hash, and sent at most once: if the outcome is unknown (timeout, crash, Gmail 5xx) it
 * is marked UNKNOWN and the owner is told to check, never retried. Every outcome is announced to the owner.
 */
export class ScheduledEmailSender {
  private w: Wakeable | undefined;
  constructor(
    private readonly d: GmailToolDeps & { notifications: NotificationService; log?: Logger },
  ) {}

  async tick(now = new Date()): Promise<number> {
    const p = this.d.prisma;
    // A send cut off by a crash or restart: it may have happened. Never repeat it.
    const stuck = await p.scheduledEmail.findMany({
      where: { status: 'SENDING', updatedAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
    });
    for (const r of stuck)
      await this.finish(r, 'UNKNOWN', 'the send was interrupted before Gmail confirmed it');

    const due = await p.scheduledEmail.findMany({
      where: { status: 'PENDING', sendAt: { lte: now } },
      orderBy: { sendAt: 'asc' },
      take: 10,
    });
    let n = 0;
    for (const r of due) {
      const claimed = await p.scheduledEmail.updateMany({
        where: { id: r.id, status: 'PENDING' },
        data: { status: 'SENDING' },
      });
      if (claimed.count !== 1) continue;
      await this.sendOne(r);
      n++;
    }
    return n;
  }

  private async sendOne(r: ScheduledEmail) {
    let api: GmailApi;
    try {
      const a = await this.d.accounts.resolve('GOOGLE', r.accountId);
      api = this.d.gmail(a.id);
      const draft = await api.getDraft(r.draftId);
      if (draftHash(parseDraftContent(draft.message)) !== r.contentHash)
        return await this.finish(r, 'FAILED', 'the draft was changed after you approved it');
    } catch (e) {
      // Nothing was sent yet, so this is a definite failure.
      const why =
        e instanceof AccountError
          ? e.message
          : e instanceof GmailApiError && e.status === 404
            ? 'the draft no longer exists'
            : 'I could not reach Gmail to check the draft';
      return this.finish(r, 'FAILED', why);
    }
    try {
      const sent = await api.sendDraft(r.draftId);
      await this.finish(r, 'SENT', undefined, sent.id);
    } catch (e) {
      if (e instanceof GmailApiError && e.status >= 400 && e.status < 500)
        await this.finish(r, 'FAILED', `Gmail refused it (${e.message})`);
      else await this.finish(r, 'UNKNOWN', 'Gmail did not confirm the send');
    }
  }

  private async finish(
    r: ScheduledEmail,
    status: 'SENT' | 'FAILED' | 'UNKNOWN',
    error?: string,
    messageId?: string,
  ) {
    const now = new Date();
    await this.d.prisma.scheduledEmail.update({
      where: { id: r.id },
      data: {
        status,
        error: error ?? null,
        messageId,
        ...(status === 'SENT' ? { sentAt: now } : {}),
      },
    });
    const what = `"${r.subject || '(no subject)'}" to ${r.to.join(', ')}`;
    const body =
      status === 'SENT'
        ? `Sent the scheduled email ${what}.`
        : status === 'FAILED'
          ? `I did not send the scheduled email ${what}: ${error}.`
          : `I tried to send the scheduled email ${what}, but ${error}, so it may or may not have gone out. Please check your Sent folder; I won't try again.`;
    this.d.log?.info({ scheduledId: r.id, status }, 'scheduled email finished');
    await this.d.notifications.notify({
      kind: status === 'SENT' ? 'email.scheduled_sent' : 'email.scheduled_failed',
      dedupeKey: `sched-email:${r.id}:${status}`,
      title: status === 'SENT' ? 'Scheduled email sent' : 'Scheduled email not sent',
      body: body.slice(0, 900),
      data: { scheduledId: r.id },
      urgent: status !== 'SENT',
    });
  }

  /** The next send time, or when a send cut off by a crash is declared unknown; null when nothing is pending. */
  async nextDueAt(): Promise<Date | null> {
    const p = this.d.prisma.scheduledEmail;
    const [pending, sending] = await Promise.all([
      p.findFirst({
        where: { status: 'PENDING' },
        orderBy: { sendAt: 'asc' },
        select: { sendAt: true },
      }),
      p.findFirst({
        where: { status: 'SENDING' },
        orderBy: { updatedAt: 'asc' },
        select: { updatedAt: true },
      }),
    ]);
    const stuck = sending ? new Date(sending.updatedAt.getTime() + 5 * 60_000 + 1) : null;
    if (!pending) return stuck;
    return stuck && stuck < pending.sendAt ? stuck : pending.sendAt;
  }

  /** A scheduled email was added or changed (NOTIFY `alfred_schedule`). */
  wake() {
    this.w?.wake();
  }

  /** No polling: a timer for the next send time, re-armed whenever the schedule changes. */
  start() {
    this.w = wakeable(
      async () => (await this.tick(), this.nextDueAt()),
      (e) => this.d.log?.error({ err: String(e) }, 'scheduled email tick failed'),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
  }
}
