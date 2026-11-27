import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SensitiveContentError, type MemoryService } from '@alfred/memory';
import { defineTool, ToolInputError, type ServerDeps } from '../define-tool.js';

const Kind = z.enum([
  'PREFERENCE',
  'PROJECT',
  'CONTACT',
  'COURSE',
  'RESPONSIBILITY',
  'ROUTINE',
  'COMMUNICATION',
  'RULE',
  'FACT',
]);

/** Single-user: the owner is resolved once per call from the database, never from tool arguments. */
export interface MemoryToolDeps {
  memory: MemoryService;
  ownerId: () => Promise<string>;
}

export function registerMemoryTools(server: McpServer, deps: ServerDeps, m: MemoryToolDeps): void {
  defineTool(server, deps, {
    name: 'memory_search',
    title: 'Search memories',
    input: z.object({
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(20).default(8),
    }),
    output: z.object({
      results: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          key: z.string().nullable(),
          content: z.string(),
          /** PROPOSED = inferred by a model and NOT confirmed by the user. */
          status: z.enum(['PROPOSED', 'CONFIRMED']),
          source: z.string(),
          confidence: z.number(),
          via: z.enum(['text', 'semantic']),
        }),
      ),
    }),
    handler: async ({ query, limit }) => {
      const found = await m.memory.search(await m.ownerId(), query, limit);
      return {
        results: found.map((r) => ({
          id: r.id,
          kind: r.kind,
          key: r.key,
          content: r.content,
          status: r.status,
          source: r.source,
          confidence: r.confidence,
          via: r.via,
        })),
      };
    },
  });

  defineTool(server, deps, {
    name: 'memory_propose',
    title: 'Propose a memory',
    input: z.object({
      kind: Kind,
      key: z
        .string()
        .min(1)
        .max(80)
        .regex(/^[a-z0-9_.-]+$/)
        .optional(),
      content: z.string().min(1).max(1000),
    }),
    output: z.object({
      id: z.string(),
      status: z.enum(['PROPOSED', 'CONFIRMED']),
      created: z.boolean(),
      note: z.string(),
    }),
    handler: async ({ kind, key, content }, ctx) => {
      try {
        const { memory, created } = await m.memory.create(await m.ownerId(), {
          kind,
          key,
          content,
          source: 'LLM_INFERRED',
          sourceRef: ctx.correlationId,
        });
        return {
          id: memory.id,
          status: memory.status,
          created,
          note: created
            ? 'Stored as unconfirmed. The user must confirm it before it is treated as fact.'
            : 'Not changed: a confirmed memory with this key already exists, or the proposal updated an unconfirmed one.',
        };
      } catch (e) {
        if (e instanceof SensitiveContentError)
          throw new ToolInputError('content looks like a secret or credential and was not stored');
        throw e;
      }
    },
  });
}
