import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { defineTool, type ServerDeps } from '../define-tool.js';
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
  opts: { defaultTimezone: string; outbox: DemoOutbox; memory?: MemoryToolDeps },
): void {
  defineTool(server, deps, {
    name: 'system_get_time',
    title: 'Current time',
    input: z.object({
      timezone: z.string().optional().describe('IANA timezone; defaults to the user timezone'),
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

  if (opts.memory) registerMemoryTools(server, deps, opts.memory);
}
