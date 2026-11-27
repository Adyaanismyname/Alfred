import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from '@alfred/llm-provider';

/**
 * Keeps an evaluation inside the provider's token-per-minute budget using the rate-limit headers the provider
 * actually returns (not a guessed limit), and tallies tokens so a run can stop at a budget.
 */
export class PacedProvider implements LlmProvider {
  readonly name: string;
  inputTokens = 0;
  outputTokens = 0;
  calls = 0;
  waitedMs = 0;
  private remaining: number | undefined;
  private resetMs = 0;
  private lastAt = 0;
  constructor(
    private readonly inner: LlmProvider,
    private readonly o: { sleep?: (ms: number) => Promise<void>; log?: (m: string) => void } = {},
  ) {
    this.name = inner.name;
  }
  get totalTokens() {
    return this.inputTokens + this.outputTokens;
  }
  private async wait(ms: number, why: string) {
    if (ms <= 0) return;
    this.waitedMs += ms;
    this.o.log?.(`waiting ${(ms / 1000).toFixed(1)}s (${why})`);
    await (this.o.sleep ?? ((t) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }
  async chat(req: LlmRequest, opts?: LlmCallOptions): Promise<LlmResponse> {
    const need =
      Math.ceil(req.messages.reduce((n, m) => n + (m.content?.length ?? 0), 0) / 3.3) +
      Math.ceil(JSON.stringify(req.tools ?? []).length / 3.3) +
      req.maxOutputTokens;
    if (this.remaining !== undefined && this.remaining < need)
      await this.wait(
        Math.max(0, this.resetMs - (Date.now() - this.lastAt)) + 300,
        `only ${this.remaining} tokens left this minute, need ~${need}`,
      );
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await this.inner.chat(req, opts);
        this.calls++;
        this.inputTokens += r.usage.inputTokens;
        this.outputTokens += r.usage.outputTokens;
        if (r.rateLimit?.remainingTokens !== undefined) {
          this.remaining = r.rateLimit.remainingTokens;
          this.resetMs = r.rateLimit.resetTokensMs ?? 0;
          this.lastAt = Date.now();
        }
        return r;
      } catch (e) {
        if (e instanceof LlmError && e.kind === 'rate_limit' && attempt < 8) {
          await this.wait(
            Math.max(e.retryAfterMs ?? 0, 5000 * attempt),
            'rate limited by the provider',
          );
          continue;
        }
        throw e;
      }
    }
  }
}
