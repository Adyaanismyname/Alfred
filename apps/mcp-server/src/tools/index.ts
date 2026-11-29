import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { calculate, CalcError, dateMath, DateMathError, isValidTimezone } from '@alfred/toolkit';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';
import { registerAssistantTools, type AssistantToolDeps } from './assistant.js';
import { registerCliTools, type CliToolDeps } from './cli.js';
import { registerCodingTools, type CodingToolDeps } from './coding.js';
import { registerGmailTools, type GmailToolDeps } from './gmail.js';
import { registerLmsTools, type LmsToolDeps } from './lms.js';
import { registerMemoryTools, type MemoryToolDeps } from './memory.js';

export interface DemoOutbox {
  readonly items: Array<{ recipient: string; text: string; at: string }>;
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Registers every tool this server exposes. New integrations add a module and a line here. */
export function registerTools(
  server: McpServer,
  deps: ServerDeps,
  opts: {
    defaultTimezone: string;
    outbox: DemoOutbox;
    memory?: MemoryToolDeps;
    assistant?: AssistantToolDeps;
    /** Enables Gmail (needs Google OAuth configured). */
    gmail?: GmailToolDeps;
    /** Enables the read-only Moodle LMS tools (LMS_ENABLED). */
    lms?: LmsToolDeps;
    /** Command-line programs through the isolated runner (CLI_ENABLED). */
    cli?: CliToolDeps;
    /** Delegated coding tasks through the isolated coding-runner (CODING_ENABLED). */
    coding?: CodingToolDeps;
    /** Register the demo stubs. Default true so tests keep working; production sets it from ENABLE_DEMO_TOOLS. */
    demoTools?: boolean;
  },
): void {
  defineTool(server, deps, {
    name: 'system_get_time',
    title: 'Current time',
    input: z.object({
      timezone: z.string().optional(),
    }),
    output: z.object({ utc: z.string(), local: z.string(), timezone: z.string() }),
    handler: async ({ timezone }) => {
      const tz = timezone ?? opts.defaultTimezone;
      if (!validTimezone(tz)) throw new Error('invalid timezone');
      const now = new Date();
      return {
        utc: now.toISOString(),
        local: new Intl.DateTimeFormat('en-GB', {
          dateStyle: 'full',
          timeStyle: 'long',
          timeZone: tz,
        }).format(now),
        timezone: tz,
      };
    },
  });

  // DEMO tool: no real external effect. Exists to exercise the approval path end to end.
  if (opts.demoTools !== false)
    defineTool(server, deps, {
      name: 'demo_send_note',
      title: 'Demo: send note',
      input: z.object({ recipient: z.string().min(1).max(200), text: z.string().min(1).max(2000) }),
      output: z.object({ queued: z.literal(true), position: z.number() }),
      handler: async ({ recipient, text }) => {
        opts.outbox.items.push({ recipient, text, at: new Date().toISOString() });
        return { queued: true as const, position: opts.outbox.items.length };
      },
    });

  // ---- deterministic helpers: the model must not do arithmetic or date maths itself
  defineTool(server, deps, {
    name: 'util_calculate',
    title: 'Calculator',
    input: z.object({
      expression: z.string().min(1).max(300),
      response_mode: z
        .enum(['direct', 'continue'])
        .optional()
        .describe(
          '"direct" when the result alone answers the owner (sent as is, no further turn); "continue" (default) when you need it for more reasoning.',
        ),
    }),
    // `answer` is the reply sent verbatim when response_mode is "direct" (see ToolPolicy.directAnswer).
    output: z.object({ expression: z.string(), value: z.number(), answer: z.string() }),
    handler: async ({ expression }) => {
      try {
        const value = calculate(expression);
        return { expression, value, answer: `${expression} = ${value}` };
      } catch (e) {
        if (e instanceof CalcError) throw new ToolInputError(`cannot evaluate: ${e.message}`);
        throw e;
      }
    },
  });

  defineTool(server, deps, {
    name: 'util_date_math',
    title: 'Date maths',
    input: z.object({
      op: z.enum(['add', 'diff', 'weekday', 'start_of_day']),
      from: z.string().min(8).max(40),
      to: z.string().min(8).max(40).optional(),
      amount: z.number().optional(),
      unit: z.enum(['days', 'hours', 'minutes']).optional(),
      timezone: z.string().optional(),
    }),
    output: z.object({
      utc: z.string().optional(),
      local: z.string().optional(),
      weekday: z.string().optional(),
      days: z.number().optional(),
      hours: z.number().optional(),
      minutes: z.number().optional(),
      calendarDays: z.number().optional(),
    }),
    handler: async (a) => {
      const timezone = a.timezone ?? opts.defaultTimezone;
      if (!isValidTimezone(timezone)) throw new ToolInputError(`unknown timezone ${timezone}`);
      try {
        switch (a.op) {
          case 'add':
            if (a.amount === undefined || !a.unit)
              throw new ToolInputError('add needs amount and unit');
            return dateMath({ op: 'add', from: a.from, amount: a.amount, unit: a.unit, timezone });
          case 'diff':
            if (!a.to) throw new ToolInputError('diff needs "to"');
            return dateMath({ op: 'diff', from: a.from, to: a.to, timezone });
          default:
            return dateMath({ op: a.op, from: a.from, timezone });
        }
      } catch (e) {
        if (e instanceof DateMathError) throw new ToolInputError(e.message);
        throw e;
      }
    },
  });

  // DEMO verifier for demo_send_note: an independent read of the outbox, not the sender's own report.
  if (opts.demoTools !== false)
    defineTool(server, deps, {
      name: 'demo_verify_note',
      title: 'Demo: verify note',
      input: z.object({
        position: z.number().int().min(1),
        recipient: z.string(),
        text: z.string(),
      }),
      output: z.object({ verified: z.boolean(), detail: z.string() }),
      handler: async ({ position, recipient, text }) => {
        const item = opts.outbox.items[position - 1];
        const verified = item?.recipient === recipient && item?.text === text;
        return {
          verified,
          detail: verified
            ? `found at position ${position}`
            : `nothing matching at position ${position}`,
        };
      },
    });

  if (opts.memory) registerMemoryTools(server, deps, opts.memory);
  if (opts.assistant) registerAssistantTools(server, deps, opts.assistant);
  if (opts.gmail) registerGmailTools(server, deps, opts.gmail);
  if (opts.lms) registerLmsTools(server, deps, opts.lms);
  if (opts.cli) registerCliTools(server, deps, opts.cli);
  if (opts.coding) registerCodingTools(server, deps, opts.coding);
}
