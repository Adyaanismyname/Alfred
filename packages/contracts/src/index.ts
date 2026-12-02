import { z } from 'zod';

// ---------- identity / origin ----------
export const RequestOrigin = z.enum(['whatsapp', 'api', 'scheduler', 'system', 'delegated']);
export type RequestOrigin = z.infer<typeof RequestOrigin>;

/** Who is acting. Single-user deployment: `owner` holds every non-restricted permission. */
export const Principal = z.object({
  origin: RequestOrigin,
  permissions: z.array(z.string()).default([]),
});
export type Principal = z.infer<typeof Principal>;

// ---------- tool policy (declared by us, never by MCP annotations) ----------
/**
 * read: automatically allowed, no state change. internal_write: automatically allowed, changes only
 * Alfred's own reversible state (e.g. proposing a memory). approval_required: external side effects.
 * restricted: never executable by the agent.
 */
export const RiskLevel = z.enum(['read', 'internal_write', 'approval_required', 'restricted']);
export type RiskLevel = z.infer<typeof RiskLevel>;

export const ToolPolicy = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/, 'namespaced snake_case, e.g. gmail_search_messages'),
  namespace: z.string(),
  description: z.string(),
  risk: RiskLevel,
  readOnly: z.boolean(),
  externalSideEffects: z.boolean(),
  requiresApproval: z.boolean(),
  requiredPermissions: z.array(z.string()).default([]),
  /** Name of the argument that identifies the integration account (e.g. "account"); absent = single default account. */
  accountArg: z.string().optional(),
  /** Read-only tool (same arguments) whose result is shown to the user as the approval preview. */
  previewTool: z.string().optional(),
  /**
   * Independent check run after this tool succeeds, BEFORE the agent may report success. The verifier is a
   * read-only tool that must return `{ verified: boolean }`. `argsFrom` maps its argument names to values taken
   * from this call: `args.<name>` or `result.<name>`.
   */
  verify: z.object({ tool: z.string(), argsFrom: z.record(z.string(), z.string()) }).optional(),
  /**
   * The model may call this tool with `response_mode: "direct"`. If that is the only call in its response and it
   * succeeds, the tool's `answer` string IS the reply: no further model call. Only for deterministic tools whose
   * output is our own (never untrusted content).
   */
  directAnswer: z.boolean().optional(),
  /** Offered to the model from the start in catalog mode (for tools too small to be worth loading). */
  alwaysOffered: z.boolean().optional(),
  timeoutMs: z.number().int().positive(),
  retry: z.object({ maxAttempts: z.number().int().min(1), backoffMs: z.number().int().min(0) }),
  idempotency: z.enum(['naturally_idempotent', 'key_required', 'not_idempotent']),
  /** Hard cap on serialized structured output, enforced by the MCP server. */
  maxResponseBytes: z
    .number()
    .int()
    .positive()
    .default(64 * 1024),
});
export type ToolPolicy = z.infer<typeof ToolPolicy>;

// ---------- approvals ----------
export const ApprovalGrant = z.object({
  approvalId: z.string(),
  tool: z.string(),
  account: z.string(),
  argsHash: z.string(),
  expiresAt: z.number().int(), // epoch ms
  nonce: z.string(),
  signature: z.string(),
});
export type ApprovalGrant = z.infer<typeof ApprovalGrant>;

/** `_meta` key under which an approval grant travels to the MCP server. */
export const APPROVAL_META_KEY = 'alfred/approval';
/** `_meta` key carrying the correlation id. */
export const CORRELATION_META_KEY = 'alfred/correlation-id';
/** `_meta` key carrying the per-call idempotency key (`<runId>:<toolCallId>`). */
export const IDEMPOTENCY_META_KEY = 'alfred/idempotency-key';

// ---------- limits ----------
export const AgentLimits = z.object({
  maxIterations: z.number().int().positive().default(12),
  maxToolCalls: z.number().int().positive().default(30),
  maxContextChars: z.number().int().positive().default(200_000), // ~50k tokens; chars/4 heuristic
  maxOutputTokens: z.number().int().positive().default(2048),
  maxDurationMs: z.number().int().positive().default(120_000),
  maxCostUsd: z.number().positive().default(0.5),
  maxParallelTools: z.number().int().positive().default(4),
  maxDelegationDepth: z.number().int().min(0).default(1),
  maxToolResultChars: z.number().int().positive().default(12_000),
});
export type AgentLimits = z.infer<typeof AgentLimits>;

// ---------- events (published to dashboard / WhatsApp, persisted in M2) ----------
export type AgentEvent =
  | { type: 'run.started'; runId: string; correlationId: string }
  /** Definitions offered during a run that it did not start with, and what asked for them. */
  | {
      type: 'tools.loaded';
      runId: string;
      via: 'use_tools' | 'find_tools' | 'direct_call';
      tools: string[];
    }
  | {
      type: 'llm.responded';
      /** Tool definitions sent with the call, and their estimated cost. */
      offeredTools?: number;
      offeredToolTokens?: number;
      /** The reply asked for more tool definitions (use_tools or find_tools). */
      discovery?: boolean;
      runId: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      latencyMs: number;
      costUsd: number;
      finishReason?: string;
      /** Calls needed for this response (1 = none retried) and total time spent waiting between them. */
      attempts?: number;
      waitedMs?: number;
      /** Provider rate-limit state after this call. */
      remainingTokens?: number;
      remainingRequests?: number;
      resetTokensMs?: number;
      /** Which provider answered, those passed over first, and what it reported or was charged. */
      provider?: string;
      switches?: Array<{ from: string; reason: string }>;
      reasoningTokens?: number;
      cachedInputTokens?: number;
      neurons?: number;
      /** Why the router chose this provider, and its estimate (llm-provider `Routing`). */
      routing?: object;
    }
  | { type: 'llm.failed'; runId: string; kind: string; status?: number; message: string }
  | { type: 'tool.requested'; runId: string; toolCallId: string; tool: string }
  | { type: 'tool.denied'; runId: string; toolCallId: string; tool: string; reason: string }
  | {
      type: 'tool.approval_required';
      runId: string;
      toolCallId: string;
      tool: string;
      actionHash: string;
    }
  | {
      type: 'tool.completed';
      runId: string;
      toolCallId: string;
      tool: string;
      durationMs: number;
      ok: boolean;
      outcome: ToolOutcome;
    }
  | { type: 'model.escalated'; runId: string; from: string; to: string; reason: string }
  /** Shadow mode only: what the heuristic checks would have objected to. The reply was delivered regardless. */
  | {
      type: 'answer.checked';
      runId: string;
      shadow: true;
      ok: boolean;
      violations: string[];
    }
  | { type: 'run.finished'; runId: string; status: string; detail?: string };

export type ToolOutcome =
  | 'ok'
  | 'tool_error'
  | 'timeout'
  | 'unknown_outcome'
  | 'blocked'
  | 'invalid_arguments'
  /** The tool returned data that does not match its declared output schema; the data is discarded. */
  | 'invalid_output';
export * from './coding.js';
