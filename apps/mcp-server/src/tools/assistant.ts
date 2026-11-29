import { createHash, randomUUID } from 'node:crypto';
import { ArtifactError, type ArtifactStore } from '@alfred/integrations';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PrismaClient } from '@alfred/database';
import {
  BRIEFING_DAYS,
  plannedReminders,
  ResponsibilityError,
  ResponsibilityService,
  upsertBriefing,
} from '@alfred/scheduler';
import { formatLocal } from '@alfred/toolkit';
import { listRecentActions } from '@alfred/database';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';
import { DELIVERY_NOTE, fileStatus, sendFilesToOwner } from './delivery.js';

export interface AssistantToolDeps {
  prisma: PrismaClient;
  timezone: string;
  /** Enables whatsapp_send_message (messaging people other than the owner). Off unless explicitly allowed. */
  thirdParty?: { dailyLimit: number };
  /** Resolves on the next change to a WhatsApp outbound row (NOTIFY `alfred_outbound`) or after `ms`. */
  outboundChanged?: (ms: number) => Promise<void>;
  artifacts: ArtifactStore;
}

const MAX_ARTIFACT_BYTES = 512 * 1024;
const ARTIFACT_TYPES: Record<string, string> = {
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  ics: 'text/calendar',
};

/** Every instant is returned twice, in UTC and in the owner's timezone, so the model never converts time zones itself. */
const when = (d: Date | null, tz: string) => ({
  utc: d ? d.toISOString() : null,
  local: d ? formatLocal(d, tz) : null,
});

export function registerAssistantTools(
  server: McpServer,
  deps: ServerDeps,
  a: AssistantToolDeps,
): void {
  const resp = new ResponsibilityService(a.prisma, { timezone: a.timezone });
  const tz = a.timezone;
  const view = (r: Awaited<ReturnType<ResponsibilityService['list']>>[number]) => {
    const due = when(r.dueAt, tz);
    const next = when(r.nextFollowUpAt, tz);
    return {
      id: r.id,
      title: r.title,
      details: r.details,
      status: r.status,
      dueAt: due.utc,
      dueAtLocal: due.local,
      overdue: r.status === 'OPEN' && r.dueAt !== null && r.dueAt < new Date(),
      nextReminderAt: next.utc,
      nextReminderAtLocal: next.local,
      remindersSent: r.followUpCount,
    };
  };
  const respShape = z.object({
    id: z.string(),
    title: z.string(),
    details: z.string().nullable(),
    status: z.enum(['OPEN', 'DONE', 'DROPPED']),
    dueAt: z.string().nullable(),
    dueAtLocal: z.string().nullable(),
    overdue: z.boolean(),
    nextReminderAt: z.string().nullable(),
    nextReminderAtLocal: z.string().nullable(),
    remindersSent: z.number(),
  });

  defineTool(server, deps, {
    name: 'responsibility_add',
    title: 'Remember a responsibility or set a reminder',
    input: z.object({
      title: z.string().min(1).max(200),
      details: z.string().max(1000).optional(),
      due: z
        .string()
        .max(40)
        .optional()
        .describe('2026-12-01T17:00 (owner local time) or ISO with UTC offset'),
      reminders: z
        .enum(['standard', 'at_due', 'none'])
        .default('standard')
        .describe('standard: day before, 2h before, at the time. at_due: only at the time.'),
    }),
    output: z.object({
      created: z.boolean(),
      responsibility: respShape,
      /** The exact times of the reminders that will be sent before it is due. Tell the owner only these. */
      reminderPlan: z.array(z.string()),
      afterDue: z.string(),
    }),
    handler: async ({ title, details, due, reminders }, ctx) => {
      try {
        const { row, created } = await resp.add({
          title,
          details,
          due,
          mode: reminders,
          source: ctx.correlationId ? 'LLM_FROM_USER_REQUEST' : 'USER_STATED',
        });
        const plan = plannedReminders(
          { dueAt: row.dueAt, mode: row.followUpMode as 'standard' | 'at_due' | 'none' },
          new Date(),
        );
        return {
          created,
          responsibility: view(row),
          reminderPlan: plan.map((d) => formatLocal(d, tz)),
          afterDue:
            row.dueAt && row.followUpMode !== 'none'
              ? "If it is still open after the due time, I keep nudging (after 4 hours, then daily, then less often) until it's done."
              : 'No further reminders are scheduled.',
        };
      } catch (e) {
        if (e instanceof ResponsibilityError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  defineTool(server, deps, {
    name: 'responsibility_list',
    title: 'List responsibilities and reminders',
    input: z.object({
      status: z.enum(['OPEN', 'DONE', 'DROPPED', 'ALL']).default('OPEN'),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.object({ items: z.array(respShape), count: z.number() }),
    handler: async ({ status, limit }) => {
      const rows = await resp.list(status, limit);
      return { items: rows.map(view), count: rows.length };
    },
  });

  defineTool(server, deps, {
    name: 'responsibility_update',
    title: 'Complete, drop, snooze, reschedule or reopen a responsibility',
    input: z.object({
      id: z.string().uuid(),
      action: z.enum(['complete', 'drop', 'snooze', 'reschedule', 'reopen']),
      until: z
        .string()
        .max(40)
        .optional()
        .describe('snooze: next reminder; reschedule: new due time; reopen: optional new due time'),
    }),
    output: z.object({ ok: z.boolean(), note: z.string() }),
    handler: async ({ id, action, until }) => {
      try {
        if ((action === 'snooze' || action === 'reschedule') && !until)
          throw new ToolInputError(`${action} needs "until"`);
        const ok =
          action === 'complete'
            ? await resp.complete(id)
            : action === 'drop'
              ? await resp.drop(id)
              : action === 'snooze'
                ? await resp.snooze(id, until!)
                : action === 'reopen'
                  ? await resp.reopen(id, until)
                  : await resp.reschedule(id, until!);
        return {
          ok,
          note: ok
            ? 'updated'
            : action === 'reopen'
              ? 'no done or dropped responsibility with that id'
              : 'no open responsibility with that id',
        };
      } catch (e) {
        if (e instanceof ResponsibilityError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  defineTool(server, deps, {
    name: 'action_history',
    title: 'What Alfred did recently',
    input: z.object({
      sinceHours: z.number().int().min(1).max(720).default(72),
      tool: z.string().max(80).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    output: z.object({
      actions: z.array(
        z.object({
          at: z.string(),
          atLocal: z.string(),
          tool: z.string(),
          args: z.unknown(),
          status: z.string(),
          result: z.unknown(),
        }),
      ),
    }),
    handler: async ({ sinceHours, tool, limit }) => {
      const writes = deps.registry
        .all()
        .filter((p) => !p.readOnly && p.risk !== 'restricted' && (!tool || p.name === tool))
        .map((p) => p.name);
      const rows = await listRecentActions(a.prisma, { tools: writes, sinceHours, limit });
      return {
        actions: rows.map((r) => ({
          at: r.at.toISOString(),
          atLocal: formatLocal(r.at, tz),
          tool: r.tool,
          args: r.args,
          status: r.status.toLowerCase(),
          result: r.result,
        })),
      };
    },
  });

  // ---- scheduled briefings: the model picks kind, time and days; the briefing text is fixed in code
  const briefingShape = z.object({
    kind: z.enum(['morning', 'evening', 'weekly']),
    time: z.string(),
    days: z.array(z.number()),
    nextRunAt: z.string().nullable(),
    nextRunAtLocal: z.string().nullable(),
    focus: z.string().nullable(),
  });
  defineTool(server, deps, {
    name: 'briefing_schedule',
    title: 'Schedule a recurring briefing',
    input: z.object({
      kind: z.enum(['morning', 'evening', 'weekly']),
      time: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .describe('24-hour local time, HH:MM'),
      days: z.enum(['daily', 'weekdays', 'weekends']).default('daily'),
      focus: z
        .string()
        .max(300)
        .optional()
        .describe(
          'What the owner wants this briefing to cover, in their words, if they said (e.g. only important emails)',
        ),
    }),
    output: z.object({ briefing: briefingShape }),
    handler: async ({ kind, time, days, focus }) => {
      const row = await upsertBriefing(a.prisma, {
        kind,
        time,
        days: [...BRIEFING_DAYS[days]],
        timezone: tz,
        focus: focus?.trim() || undefined,
      });
      const n = when(row.nextRunAt, tz);
      return {
        briefing: {
          kind,
          time,
          days: [...BRIEFING_DAYS[days]],
          nextRunAt: n.utc,
          nextRunAtLocal: n.local,
          focus: focus?.trim() || null,
        },
      };
    },
  });
  defineTool(server, deps, {
    name: 'briefing_list',
    title: 'List scheduled briefings',
    input: z.object({}),
    output: z.object({ briefings: z.array(briefingShape.extend({ enabled: z.boolean() })) }),
    handler: async () => {
      const rows = await a.prisma.automation.findMany({
        where: { kind: 'briefing' },
        orderBy: { name: 'asc' },
      });
      return {
        briefings: rows.map((r) => {
          const c = r.config as {
            briefing: 'morning' | 'evening' | 'weekly';
            time: string;
            days: number[];
            focus?: string;
          };
          const n = when(r.nextRunAt, tz);
          return {
            kind: c.briefing,
            time: c.time,
            days: c.days,
            enabled: r.enabled,
            nextRunAt: n.utc,
            nextRunAtLocal: n.local,
            focus: c.focus ?? null,
          };
        }),
      };
    },
  });
  defineTool(server, deps, {
    name: 'briefing_cancel',
    title: 'Cancel a scheduled briefing',
    input: z.object({ kind: z.enum(['morning', 'evening', 'weekly']) }),
    output: z.object({ cancelled: z.boolean() }),
    handler: async ({ kind }) => ({
      cancelled:
        (
          await a.prisma.automation.updateMany({
            where: { name: `briefing-${kind}`, kind: 'briefing' },
            data: { enabled: false, nextRunAt: null },
          })
        ).count === 1,
    }),
  });

  // ---- files: received attachments and generated reports
  defineTool(server, deps, {
    name: 'attachment_list',
    title: 'List stored files (artifacts)',
    input: z.object({
      id: z.string().uuid().optional().describe('one file: its metadata'),
      direction: z.enum(['IN', 'OUT']).optional(),
      source: z.enum(['whatsapp', 'lms', 'gmail', 'generated']).optional(),
      filename: z.string().max(100).optional().describe('words in the file name'),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    output: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          direction: z.string(),
          source: z.string(),
          filename: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          hasText: z.boolean(),
          createdAt: z.string(),
          createdAtLocal: z.string(),
          lastSend: z
            .enum(['queued', 'sent', 'delivered', 'read', 'failed'])
            .nullable()
            .describe('outcome of the latest WhatsApp send of this file; null = never sent'),
        }),
      ),
    }),
    handler: async ({ id, direction, source, filename, limit }) => {
      const words = (filename ?? '').split(/\s+/).filter(Boolean).slice(0, 5);
      const rows = await a.prisma.attachment.findMany({
        where: {
          id,
          direction,
          source,
          AND: words.map((w) => ({ filename: { contains: w, mode: 'insensitive' as const } })),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          direction: true,
          source: true,
          filename: true,
          mimeType: true,
          sizeBytes: true,
          createdAt: true,
        },
      });
      const ids = rows.map((r) => r.id);
      const [sends, withText] = await Promise.all([
        a.prisma.channelOutbound.findMany({
          where: { attachmentId: { in: ids }, recipient: null },
          orderBy: { createdAt: 'desc' },
          select: { attachmentId: true, status: true, delivery: true },
        }),
        a.prisma.attachment.findMany({
          where: { id: { in: ids }, text: { not: null } },
          select: { id: true },
        }),
      ]);
      return {
        items: rows.map((r) => {
          const s = sends.find((x) => x.attachmentId === r.id);
          return {
            id: r.id,
            direction: r.direction,
            source: r.source,
            filename: r.filename,
            mimeType: r.mimeType,
            sizeBytes: r.sizeBytes,
            hasText: withText.some((x) => x.id === r.id),
            createdAt: r.createdAt.toISOString(),
            createdAtLocal: formatLocal(r.createdAt, tz),
            lastSend: s ? fileStatus(s) : null,
          };
        }),
      };
    },
  });

  defineTool(server, deps, {
    name: 'attachment_read',
    title: 'Read the text of an attachment',
    input: z.object({
      id: z.string().uuid(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(100).max(20000).default(8000),
    }),
    output: z.object({
      filename: z.string(),
      source: z.string().nullable(),
      text: z.string(),
      offset: z.number(),
      total: z.number(),
      hasMore: z.boolean(),
    }),
    handler: async ({ id, offset, limit }) => {
      const r = await a.prisma.attachment.findUnique({
        where: { id },
        select: { filename: true, text: true, textSource: true },
      });
      if (!r) throw new ToolInputError('no attachment with that id');
      if (r.text === null)
        throw new ToolInputError('no text could be extracted from this attachment');
      return {
        filename: r.filename,
        source: r.textSource,
        text: r.text.slice(offset, offset + limit),
        offset,
        total: r.text.length,
        hasMore: offset + limit < r.text.length,
      };
    },
  });

  defineTool(server, deps, {
    name: 'artifact_create',
    title: 'Create a report or file',
    input: z.object({
      filename: z
        .string()
        .min(1)
        .max(100)
        .describe('with extension: .md .txt .csv .json .html .ics'),
      content: z.string().min(1).max(MAX_ARTIFACT_BYTES),
    }),
    output: z.object({
      id: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number(),
    }),
    handler: async ({ filename, content }) => {
      const ext = filename.split('.').pop()?.toLowerCase() ?? '';
      const mimeType = ARTIFACT_TYPES[ext];
      if (!mimeType)
        throw new ToolInputError(
          `unsupported file type; use one of: ${Object.keys(ARTIFACT_TYPES).join(', ')}`,
        );
      const data = new TextEncoder().encode(content);
      if (data.byteLength > MAX_ARTIFACT_BYTES) throw new ToolInputError('file too large');
      try {
        const r = await a.artifacts.put({
          direction: 'OUT',
          source: 'generated',
          filename,
          mimeType,
          data,
          text: content,
          textSource: 'generated',
        });
        return { id: r.id, filename: r.filename, mimeType: r.mimeType, sizeBytes: r.sizeBytes };
      } catch (e) {
        if (e instanceof ArtifactError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  // ---- messaging someone else (opt-in; always approved by the owner, always verified afterwards)
  if (a.thirdParty) {
    const limit = a.thirdParty.dailyLimit;
    defineTool(server, deps, {
      name: 'whatsapp_send_message',
      title: 'Send a WhatsApp message to someone else',
      input: z.object({
        to: z
          .string()
          .min(7)
          .max(25)
          .describe('full phone number with country code, e.g. +923001234567'),
        text: z.string().min(1).max(1500),
      }),
      output: z.object({
        outboundId: z.string(),
        to: z.string(),
        status: z.enum(['sent', 'queued']),
      }),
      handler: async ({ to, text }, ctx) => {
        const digits = to.replace(/[\s\-().+]/g, '');
        if (!/^\d{7,15}$/.test(digits))
          throw new ToolInputError(
            '"to" must be a full phone number with country code, e.g. +923001234567',
          );
        const link = await a.prisma.setting.findUnique({ where: { key: 'whatsapp.link' } });
        if ((link?.value as { state?: string } | null)?.state !== 'ready')
          throw new ToolInputError('WhatsApp is not connected right now, so nothing was sent');
        const today = await a.prisma.channelOutbound.count({
          where: { recipient: { not: null }, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
        });
        if (today >= limit)
          throw new ToolInputError(
            `daily limit of ${limit} messages to other people reached; try again tomorrow`,
          );
        const key = `msg:${ctx.correlationId ?? randomUUID()}:${createHash('sha256').update(`${digits}\n${text}`).digest('hex').slice(0, 16)}`;
        await a.prisma.channelOutbound.createMany({
          data: [
            {
              dedupeKey: key,
              kind: 'message',
              refType: 'recipient',
              refId: digits,
              recipient: digits,
              text,
            },
          ],
          skipDuplicates: true,
        });
        const row = await a.prisma.channelOutbound.findUniqueOrThrow({ where: { dedupeKey: key } });
        // The gateway sends it within a couple of seconds; wait (for its status change, not on a timer) so the
        // result can say what really happened.
        const deadline = Date.now() + 25_000;
        for (;;) {
          const changed = a.outboundChanged?.(Math.max(0, deadline - Date.now())); // before the read: no lost wake-up
          const r = await a.prisma.channelOutbound.findUniqueOrThrow({ where: { id: row.id } });
          if (r.status === 'SENT')
            return { outboundId: r.id, to: `+${digits}`, status: 'sent' as const };
          if (r.status === 'FAILED')
            throw new ToolInputError(
              `WhatsApp could not send it (${r.lastError ?? 'unknown error'})`,
            );
          if (!changed || Date.now() >= deadline) break;
          await changed;
        }
        return { outboundId: row.id, to: `+${digits}`, status: 'queued' as const };
      },
    });
    defineTool(server, deps, {
      name: 'whatsapp_verify_sent',
      title: 'Verify a WhatsApp message was handed over',
      input: z.object({ outboundId: z.string().uuid() }),
      output: z.object({ verified: z.boolean(), detail: z.string() }),
      handler: async ({ outboundId }) => {
        const r = await a.prisma.channelOutbound.findUnique({
          where: { id: outboundId },
          select: { status: true, sentAt: true },
        });
        const verified = r?.status === 'SENT';
        return {
          verified,
          detail: !r
            ? 'no such message'
            : verified
              ? 'WhatsApp accepted it (handed over; this does not show whether the person has read it)'
              : `not sent yet (status ${r.status.toLowerCase()})`,
        };
      },
    });
  }

  defineTool(server, deps, {
    name: 'artifact_send',
    title: 'Send stored files to the owner on WhatsApp',
    input: z.object({
      ids: z.array(z.string().uuid()).min(1).max(10),
      caption: z.string().max(500).optional().describe('shown under the first file'),
    }),
    output: z.object({
      files: z.array(
        z.object({
          id: z.string(),
          filename: z.string(),
          status: z.enum(['sent', 'delivered', 'read', 'queued', 'failed']),
          error: z.string().nullable(),
        }),
      ),
      ok: z.boolean().describe('false if any file failed'),
      note: z.string(),
    }),
    handler: async ({ ids, caption }, ctx) => {
      const unique = [...new Set(ids)];
      const rows = await a.prisma.attachment.findMany({
        where: { id: { in: unique } },
        select: { id: true, filename: true },
      });
      const missing = unique.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length)
        throw new ToolInputError(
          `no stored file with id ${missing.join(', ')}; nothing was sent (find it with attachment_list)`,
        );
      const result = await sendFilesToOwner(
        a.prisma,
        unique.map((id, i) => ({
          attachmentId: id,
          key: `artifact:${id}`,
          caption: i === 0 ? caption : undefined,
        })),
        { correlationId: ctx.correlationId, outboundChanged: a.outboundChanged },
      );
      const files = unique.map((id) => ({
        id,
        filename: rows.find((r) => r.id === id)!.filename,
        ...result.get(`artifact:${id}`)!,
      }));
      return { files, ok: files.every((f) => f.status !== 'failed'), note: DELIVERY_NOTE };
    },
  });
}
