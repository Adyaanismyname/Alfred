import type { McpServer } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import {
  ApprovalGrant,
  APPROVAL_META_KEY,
  CORRELATION_META_KEY,
  IDEMPOTENCY_META_KEY,
} from '@alfred/contracts';
import {
  accountFor,
  verifyAndConsumeGrant,
  type NonceStore,
  type ToolPolicyRegistry,
} from '@alfred/permissions';
import type { Logger } from '@alfred/observability';

export interface ServerDeps {
  registry: ToolPolicyRegistry;
  approvalSecret: string;
  nonces: NonceStore;
  log: Logger;
}

export interface ToolDefinition<I extends z.ZodObject, O extends z.ZodObject> {
  name: string;
  title: string;
  input: I;
  output: O;
  handler: (
    args: z.infer<I>,
    ctx: {
      correlationId?: string;
      /** `<runId>:<toolCallId>`: the same call retried has the same key. */ idempotencyKey?: string;
    },
  ) => Promise<z.infer<O>>;
}

/** Throw from a handler for a caller mistake; message and details are returned verbatim, so keep them non-sensitive. */
export class ToolInputError extends Error {
  constructor(
    message: string,
    readonly code = 'invalid_request',
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const fail = (code: string, message: string, details: Record<string, unknown> = {}) => ({
  isError: true as const,
  content: [{ type: 'text' as const, text: JSON.stringify({ error: code, message, ...details }) }],
});

/**
 * Registers a tool whose policy comes from OUR manifest (never from the caller). The server
 * enforces approval grants and response-size limits itself, independently of the agent.
 * A tool without a manifest entry throws at startup.
 */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(
  server: McpServer,
  deps: ServerDeps,
  def: ToolDefinition<I, O>,
): void {
  const policy = deps.registry.require(def.name);
  // Annotations are advertised hints only; nothing here or in the agent relies on them.
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: policy.description,
      inputSchema: def.input,
      outputSchema: def.output,
      annotations: {
        readOnlyHint: policy.readOnly,
        destructiveHint: !policy.readOnly && policy.externalSideEffects,
        idempotentHint: policy.idempotency === 'naturally_idempotent',
      },
    },
    (async (args: z.infer<I>, ctx: { mcpReq: { _meta?: Record<string, unknown> } }) => {
      const meta = ctx.mcpReq._meta ?? {};
      const correlationId =
        typeof meta[CORRELATION_META_KEY] === 'string'
          ? (meta[CORRELATION_META_KEY] as string)
          : undefined;
      const log = deps.log.child({ tool: def.name, correlationId });

      if (policy.risk === 'restricted') return fail('restricted', 'this tool cannot be executed');

      if (policy.requiresApproval) {
        const parsed = ApprovalGrant.safeParse(meta[APPROVAL_META_KEY]);
        if (!parsed.success) return fail('approval_required', 'a valid approval grant is required');
        const account = accountFor(policy, args as Record<string, unknown>);
        const check = await verifyAndConsumeGrant(deps.approvalSecret, deps.nonces, parsed.data, {
          tool: def.name,
          account,
          args,
        });
        if (!check.ok) {
          log.warn({ reason: check.reason }, 'approval grant rejected');
          return fail(`approval_${check.reason}`, 'approval grant was rejected');
        }
      }

      try {
        const idempotencyKey =
          typeof meta[IDEMPOTENCY_META_KEY] === 'string'
            ? (meta[IDEMPOTENCY_META_KEY] as string)
            : undefined;
        const out = def.output.parse(await def.handler(args, { correlationId, idempotencyKey }));
        const text = JSON.stringify(out);
        if (Buffer.byteLength(text) > policy.maxResponseBytes)
          return fail(
            'response_too_large',
            'result exceeds the size limit; request a narrower page',
          );
        return { structuredContent: out, content: [{ type: 'text' as const, text }] };
      } catch (e) {
        if (e instanceof ToolInputError) return fail(e.code, e.message, e.details);
        log.error({ err: e instanceof Error ? e.message : 'unknown' }, 'tool handler failed');
        return fail('internal_error', 'the tool failed');
      }
    }) as never,
  );
}
