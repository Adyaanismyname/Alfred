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

export type ReasoningEffort = 'low' | 'medium' | 'high';

/** Provider rate-limit state from the last response's headers (what is left, and when it refills). */
export interface RateLimitInfo {
  limitRequests?: number;
  remainingRequests?: number;
  limitTokens?: number;
  remainingTokens?: number;
  resetRequestsMs?: number;
  resetTokensMs?: number;
}

export interface LlmRequest {
  profile: ModelProfile;
  messages: LlmMessage[];
  tools?: LlmToolDef[];
  maxOutputTokens: number;
  temperature?: number;
  /** Reasoning models only. Unset = the provider's default. */
  reasoningEffort?: ReasoningEffort;
  parallelToolCalls?: boolean;
  /** Ask for a reply matching this JSON Schema. Sent only to providers that take `response_format`. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /** Where the provider reports them (both are already counted in the totals above). */
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

/** A provider that was passed over for this call, and why. */
export interface ProviderSwitch {
  from: string;
  reason: 'cooldown' | 'capacity' | 'too_large' | 'quota' | LlmErrorKind;
}

/** Why the router sent a call where it did. Numbers only: no conversation text. */
export interface Routing {
  /** `preferred`, `waited` (for the preferred provider) or `switched:<what stopped the preferred one>`. */
  why: string;
  priority: 'interactive' | 'background';
  /** The answering route's estimate before sending, to compare with the reported usage. */
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedNeurons?: number;
  /** Every route as it looked when the call was routed. */
  considered: Array<{
    route: string;
    /** Why it did not answer; absent for the one that did and for those never reached. */
    skipped?: string;
    /** Absent = it could never take this request. */
    waitMs?: number;
    allowedWaitMs?: number;
    expectedLatencyMs: number;
  }>;
}

export interface LlmResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'other';
  usage: LlmUsage;
  model: string;
  /** Which provider answered, when a router chose. */
  provider?: string;
  switches?: ProviderSwitch[];
  routing?: Routing;
  /** Cloudflare neurons this call was charged against the daily allowance (estimate). */
  neurons?: number;
  latencyMs: number;
  /** Estimate from configured prices; NOT provider billing. */
  estimatedCostUsd: number;
  /** From response headers, when the provider sends them. */
  rateLimit?: RateLimitInfo;
  /** Calls made to get this response (1 = no retry) and time spent waiting between them. */
  attempts?: number;
  waitedMs?: number;
}

export interface LlmCallOptions {
  signal?: AbortSignal;
  /** When set, the provider streams and reports text deltas (tool calls are accumulated). */
  onTextDelta?: (delta: string) => void;
  /** Who is waiting: the owner (interactive) or nobody (background). Only affects where and when a call starts. */
  priority?: 'interactive' | 'background';
  /** The longest this call may wait for rate-limit capacity before being refused (set by the router). */
  maxWaitMs?: number;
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
      /** The provider's own error code. */
      code?: string;
      /** The model called this tool although the request did not offer it, and the provider refused the reply. */
      tool?: string;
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
  /** Called before each retry, so waits are visible in logs instead of looking like a slow model. */
  onRetry?: (i: {
    attempt: number;
    kind: LlmErrorKind;
    status?: number;
    retryAfterMs?: number;
    waitMs: number;
  }) => void;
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
    let waitedMs = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.inner.chat(req, opts);
        return attempt === 1
          ? res
          : { ...res, attempts: attempt, waitedMs: waitedMs + (res.waitedMs ?? 0) };
      } catch (e) {
        if (
          !(e instanceof LlmError) ||
          !e.retryable ||
          attempt >= this.o.maxAttempts ||
          // told to wait longer than we ever would: retrying sooner only fails again, later
          (e.kind === 'rate_limit' && (e.retryAfterMs ?? 0) > this.o.maxDelayMs) ||
          opts.signal?.aborted
        )
          throw e;
        const backoff = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.max(e.retryAfterMs ?? 0, Math.round(backoff * (0.5 + rnd() / 2)));
        const waitMs = Math.min(delay, this.o.maxDelayMs);
        this.o.onRetry?.({
          attempt,
          kind: e.kind,
          status: e.opts.status,
          retryAfterMs: e.retryAfterMs,
          waitMs,
        });
        waitedMs += waitMs;
        await sleep(waitMs, opts.signal);
      }
    }
  }
}

export * from './gate.js';
export * from './failover.js';
export * from './quota.js';
export * from './openai.js';
export * from './cloudflare.js';
export * from './entrim.js';
