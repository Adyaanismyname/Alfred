// Provider-independent LLM interface. Concrete providers live in sibling entry points.

/**
 * fast: cheap background work. reasoning: hard problems and escalation. chat: the owner's live conversation. If no
 * `chat` model is configured it uses the `reasoning` one.
 */
export type ModelProfile = 'fast' | 'reasoning' | 'chat';

export interface LlmToolCall {
  id: string;
  name: string;
  /** Raw JSON string exactly as the model produced it (may be malformed). */
  arguments: string;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface LlmToolDef {
  name: string;
  description: string;
  /** JSON Schema object. */
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  profile: ModelProfile;
  messages: LlmMessage[];
  tools?: LlmToolDef[];
  maxOutputTokens: number;
  temperature?: number;
  parallelToolCalls?: boolean;
}

export interface LlmResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'other';
  usage: { inputTokens: number; outputTokens: number };
  model: string;
  latencyMs: number;
  /** Estimate from configured prices; NOT provider billing. */
  estimatedCostUsd: number;
}

export interface LlmCallOptions {
  signal?: AbortSignal;
  /** When set, the provider streams and reports text deltas (tool calls are accumulated). */
  onTextDelta?: (delta: string) => void;
}

export interface LlmProvider {
  readonly name: string;
  chat(req: LlmRequest, opts?: LlmCallOptions): Promise<LlmResponse>;
}

export type LlmErrorKind =
  | 'rate_limit'
  | 'auth'
  | 'bad_request'
  | 'timeout'
  | 'server'
  | 'connection'
  | 'cancelled'
  | 'invalid_response';

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: LlmErrorKind,
    readonly opts: {
      retryable?: boolean;
      retryAfterMs?: number;
      status?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = 'LlmError';
  }
  get retryable(): boolean {
    return (
      this.opts.retryable ?? ['rate_limit', 'timeout', 'server', 'connection'].includes(this.kind)
    );
  }
  get retryAfterMs(): number | undefined {
    return this.opts.retryAfterMs;
  }
}

export interface Pricing {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

export function estimateCostUsd(
  p: Pricing,
  usage: { inputTokens: number; outputTokens: number },
): number {
  return (
    (usage.inputTokens * p.inputPerMTokUsd + usage.outputTokens * p.outputPerMTokUsd) / 1_000_000
  );
}

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new LlmError('cancelled', 'cancelled'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new LlmError('cancelled', 'cancelled'));
      },
      { once: true },
    );
  });

/** Wraps any provider with bounded exponential backoff + jitter, honouring retry-after. */
export class RetryingProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly inner: LlmProvider,
    private readonly o: RetryOptions,
  ) {
    this.name = inner.name;
  }
  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const sleep = this.o.sleep ?? defaultSleep;
    const rnd = this.o.random ?? Math.random;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.inner.chat(req, opts);
      } catch (e) {
        if (
          !(e instanceof LlmError) ||
          !e.retryable ||
          attempt >= this.o.maxAttempts ||
          opts.signal?.aborted
        )
          throw e;
        const backoff = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.max(e.retryAfterMs ?? 0, Math.round(backoff * (0.5 + rnd() / 2)));
        await sleep(Math.min(delay, this.o.maxDelayMs), opts.signal);
      }
    }
  }
}
