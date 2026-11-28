import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from './index.js';

export interface FallbackOptions {
  /** True while the primary is known to be rate-limited (shared gate state): go to the fallback without trying it. */
  primaryBlocked?: () => Promise<boolean>;
  onFallback?: (i: { reason: 'rate_limited' | 'cooldown'; profile: string }) => void;
}

/**
 * When the primary model's rate limit is used up (a 429, or a cooldown another worker already saw), the same request
 * goes to the fallback model instead of waiting. Groq limits are per model, so the fallback has its own budget. Only
 * rate limits switch models: any other error is the primary's to report. The response names the model that answered.
 */
export class FallbackProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly primary: LlmProvider,
    private readonly fallback: LlmProvider,
    private readonly o: FallbackOptions = {},
  ) {
    this.name = primary.name;
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    if (await (this.o.primaryBlocked?.() ?? Promise.resolve(false)).catch(() => false)) {
      this.o.onFallback?.({ reason: 'cooldown', profile: req.profile });
      return this.fallback.chat(req, opts);
    }
    try {
      return await this.primary.chat(req, opts);
    } catch (e) {
      if (!(e instanceof LlmError) || e.kind !== 'rate_limit' || opts.signal?.aborted) throw e;
      this.o.onFallback?.({ reason: 'rate_limited', profile: req.profile });
      return this.fallback.chat(req, opts);
    }
  }
}
