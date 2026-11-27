import type { ApprovalGrant, ToolOutcome } from '@alfred/contracts';

/** A tool as discovered from a gateway. Descriptions are NOT used for authorization. */
export interface GatewayTool {
  name: string;
  description?: string;
  /** JSON Schema (type: "object"). */
  inputSchema: Record<string, unknown>;
  /** Declared shape of the structured result. When present, results are validated against it. */
  outputSchema?: Record<string, unknown>;
}

export interface ToolCallRequest {
  name: string;
  args: Record<string, unknown>;
  grant?: ApprovalGrant;
  correlationId: string;
  /** Stable per call (`<runId>:<toolCallId>`); servers may use it to deduplicate. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** `isError` = the tool ran (or was rejected by the server) and reported a failure. */
export interface ToolCallResult {
  isError: boolean;
  data: unknown;
}

export type ToolGatewayErrorKind = 'timeout' | 'disconnected' | 'cancelled' | 'protocol';

export class ToolGatewayError extends Error {
  constructor(
    message: string,
    readonly kind: ToolGatewayErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ToolGatewayError';
  }
}

export interface ToolGateway {
  listTools(): Promise<GatewayTool[]>;
  /** Throws ToolGatewayError for transport/protocol failures; returns isError for tool-level failures. */
  callTool(req: ToolCallRequest): Promise<ToolCallResult>;
}

/**
 * Durable journal of tool execution. `beginToolCall` must persist BEFORE the tool runs and
 * return 'already_started' if this call was begun earlier (e.g. by a process that crashed).
 */
export interface RunJournal {
  beginToolCall(c: {
    toolCallId: string;
    tool: string;
    args: Record<string, unknown>;
    actionHash: string;
    sideEffect: boolean;
    grantNonce?: string | undefined;
    idempotencyKey: string;
  }): Promise<'started' | 'already_started'>;
  completeToolCall(c: {
    toolCallId: string;
    outcome: ToolOutcome;
    durationMs: number;
  }): Promise<void>;
}
