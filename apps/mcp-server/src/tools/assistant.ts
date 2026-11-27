import { createHash, randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PrismaClient } from '@alfred/database';
import {
  BRIEFING_DAYS,
  ResponsibilityError,
  ResponsibilityService,
  upsertBriefing,
} from '@alfred/scheduler';
import { formatLocal } from '@alfred/toolkit';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';

export interface AssistantToolDeps {
  prisma: PrismaClient;
  timezone: string;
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

const safeName = (n: string) =>
  n
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100);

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
        .describe(
          "When it is due: 2026-12-01T17:00 (the owner's local time) or an ISO time with a UTC offset",
        ),
      reminders: z
        .enum(['standard', 'at_due', 'none'])
        .default('standard')
        .describe(
          'standard: a day before, two hours before and at the time. at_due: only at the time. Overdue items are always followed up.',
        ),
    }),
    output: z.object({
      created: z.boolean(),
      responsibility: respShape,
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
        return { created, responsibility: view(row) };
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
      status: z.enum(['OPEN', 'DONE', 'DROPPED']).default('OPEN'),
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
    title: 'Complete, drop, snooze or reschedule a responsibility',
    input: z.object({
      id: z.string().uuid(),
      action: z.enum(['complete', 'drop', 'snooze', 'reschedule']),
      until: z
        .string()
        .max(40)
        .optional()
        .describe('snooze: when to remind next; reschedule: the new due time'),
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
                : await resp.reschedule(id, until!);
        return { ok, note: ok ? 'updated' : 'no open responsibility with that id' };
      } catch (e) {
        if (e instanceof ResponsibilityError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  // ---- scheduled briefings: the model picks kind, time and days; the briefing text is fixed in code
  const briefingShape = z.object({
    kind: z.enum(['morning', 'evening', 'weekly']),
    time: z.string(),
    days: z.array(z.number()),
    nextRunAt: z.string().nullable(),
    nextRunAtLocal: z.string().nullable(),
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
    }),
    output: z.object({ briefing: briefingShape }),
    handler: async ({ kind, time, days }) => {
      const row = await upsertBriefing(a.prisma, {
        kind,
        time,
        days: [...BRIEFING_DAYS[days]],
        timezone: tz,
      });
      const n = when(row.nextRunAt, tz);
      return {
        briefing: {
          kind,
          time,
          days: [...BRIEFING_DAYS[days]],
          nextRunAt: n.utc,
          nextRunAtLocal: n.local,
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
          };
          const n = when(r.nextRunAt, tz);
          return {
            kind: c.briefing,
            time: c.time,
            days: c.days,
            enabled: r.enabled,
            nextRunAt: n.utc,
            nextRunAtLocal: n.local,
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
    title: 'List stored attachments',
    input: z.object({
      direction: z.enum(['IN', 'OUT']).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    output: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          direction: z.string(),
          filename: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          hasText: z.boolean(),
          createdAt: z.string(),
          createdAtLocal: z.string(),
        }),
      ),
    }),
    handler: async ({ direction, limit }) => {
      const rows = await a.prisma.attachment.findMany({
        where: { direction },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          direction: true,
          filename: true,
          mimeType: true,
          sizeBytes: true,
          text: true,
          createdAt: true,
        },
      });
      return {
        items: rows.map((r) => ({
          id: r.id,
          direction: r.direction,
          filename: r.filename,
          mimeType: r.mimeType,
          sizeBytes: r.sizeBytes,
          hasText: Boolean(r.text),
          createdAt: r.createdAt.toISOString(),
          createdAtLocal: formatLocal(r.createdAt, tz),
        })),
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
      const name = safeName(filename);
      const ext = name.split('.').pop()?.toLowerCase() ?? '';
      const mimeType = ARTIFACT_TYPES[ext];
      if (!mimeType)
        throw new ToolInputError(
          `unsupported file type; use one of: ${Object.keys(ARTIFACT_TYPES).join(', ')}`,
        );
      const data = new TextEncoder().encode(content);
      if (data.byteLength > MAX_ARTIFACT_BYTES) throw new ToolInputError('file too large');
      const row = await a.prisma.attachment.create({
        data: {
          direction: 'OUT',
          filename: name,
          mimeType,
          sizeBytes: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
          data,
          text: content,
          textSource: 'generated',
        },
        select: { id: true, filename: true, mimeType: true, sizeBytes: true },
      });
      return row;
    },
  });

  defineTool(server, deps, {
    name: 'artifact_send',
    title: 'Send a stored file to the owner on WhatsApp',
    input: z.object({ id: z.string().uuid(), caption: z.string().max(500).optional() }),
    output: z.object({ queued: z.boolean(), note: z.string() }),
    handler: async ({ id, caption }, ctx) => {
      const att = await a.prisma.attachment.findUnique({ where: { id }, select: { id: true } });
      if (!att) throw new ToolInputError('no attachment with that id');
      // Only ever to the owner's own chat; delivery is asynchronous and idempotent per run.
      await a.prisma.channelOutbound.createMany({
        data: [
          {
            dedupeKey: `artifact:${id}:${ctx.correlationId ?? randomUUID()}`,
            kind: 'report',
            refType: 'attachment',
            refId: id,
            attachmentId: id,
            text: caption,
          },
        ],
        skipDuplicates: true,
      });
      return {
        queued: true,
        note: "Queued for delivery to the owner's WhatsApp. Delivery is asynchronous; do not tell the owner it has arrived.",
      };
    },
  });
}
