import Groq, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  RateLimitError,
} from 'groq-sdk';
import {
  estimateCostUsd,
  LlmError,
  type LlmCallOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type ModelProfile,
  type Pricing,
  type RateLimitInfo,
} from './index.js';

export interface GroqProviderConfig {
  apiKey: string;
  models: Record<'fast' | 'reasoning', string> & { chat?: string };
  pricing: Record<'fast' | 'reasoning', Pricing> & { chat?: Pricing };
  timeoutMs?: number;
  /** Test seam; defaults to the real SDK client. */
  client?: GroqLike;
}

/** The slice of the SDK we use. */
export interface GroqLike {
  chat: {
    completions: { create(body: unknown, opts?: { signal?: AbortSignal }): Promise<unknown> };
  };
  models: { list(): Promise<{ data: Array<{ id: string; active?: boolean }> }> };
}

export function toGroqMessages(messages: LlmMessage[]): unknown[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: c.arguments },
                })),
              }
            : {}),
        };
      case 'tool':
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      default:
        return { role: m.role, content: m.content };
    }
  });
}

/** "7.66s", "2m59.56s", "120ms" -> milliseconds. */
export function parseResetDuration(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  let total = 0;
  let seen = false;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    seen = true;
    const n = Number(m[1]);
    total +=
      m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60_000 : n * 3_600_000;
  }
  return seen ? Math.round(total) : undefined;
}

export function parseRateLimit(
  h: { get(name: string): string | null } | undefined,
): RateLimitInfo | undefined {
  if (!h) return undefined;
  const num = (k: string) => {
    const v = Number(h.get(k));
    return h.get(k) !== null && Number.isFinite(v) ? v : undefined;
  };
  const r: RateLimitInfo = {
    limitRequests: num('x-ratelimit-limit-requests'),
    remainingRequests: num('x-ratelimit-remaining-requests'),
    limitTokens: num('x-ratelimit-limit-tokens'),
    remainingTokens: num('x-ratelimit-remaining-tokens'),
    resetRequestsMs: parseResetDuration(h.get('x-ratelimit-reset-requests')),
    resetTokensMs: parseResetDuration(h.get('x-ratelimit-reset-tokens')),
  };
  return Object.values(r).some((v) => v !== undefined) ? r : undefined;
}

export function classifyGroqError(e: unknown): LlmError {
  if (e instanceof LlmError) return e;
  if (e instanceof APIUserAbortError)
    return new LlmError('request cancelled', 'cancelled', { cause: e });
  if (e instanceof APIConnectionTimeoutError)
    return new LlmError('provider timeout', 'timeout', { cause: e });
  if (e instanceof APIConnectionError)
    return new LlmError('provider connection error', 'connection', { cause: e });
  if (e instanceof RateLimitError) {
    const ra = Number(e.headers?.get('retry-after'));
    return new LlmError('rate limited', 'rate_limit', {
      status: 429,
      retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
      cause: e,
    });
  }
  if (e instanceof APIError) {
    const s = e.status ?? 0;
    if (s === 401 || s === 403)
      return new LlmError('provider authentication failed', 'auth', {
        status: s,
        retryable: false,
        cause: e,
      });
    if (s === 408) return new LlmError('provider timeout', 'timeout', { status: s, cause: e });
    if (s >= 500) return new LlmError(`provider error ${s}`, 'server', { status: s, cause: e });
    return new LlmError(`provider rejected request (${s}): ${e.message}`, 'bad_request', {
      status: s,
      retryable: false,
      cause: e,
    });
  }
  return new LlmError('unexpected provider failure', 'invalid_response', {
    retryable: false,
    cause: e,
  });
}

const finish = (r: string | null | undefined): LlmResponse['finishReason'] =>
  r === 'stop' || r === 'tool_calls' || r === 'length' ? r : 'other';

type Usage = { prompt_tokens?: number; completion_tokens?: number } | null | undefined;

export class GroqProvider implements LlmProvider {
  readonly name = 'groq';
  private readonly client: GroqLike;
  constructor(private readonly cfg: GroqProviderConfig) {
    this.client =
      cfg.client ??
      (new Groq({
        apiKey: cfg.apiKey,
        maxRetries: 0,
        timeout: cfg.timeoutMs ?? 60_000,
      }) as unknown as GroqLike);
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const model = this.cfg.models[req.profile] ?? this.cfg.models.reasoning;
    const started = Date.now();
    const body: Record<string, unknown> = {
      model,
      messages: toGroqMessages(req.messages),
      max_completion_tokens: req.maxOutputTokens,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
            tool_choice: 'auto',
            parallel_tool_calls: req.parallelToolCalls ?? true,
          }
        : {}),
    };
    try {
      const out = opts.onTextDelta
        ? await this.stream(body, opts)
        : await this.complete(body, opts);
      const cost = estimateCostUsd(
        this.cfg.pricing[req.profile] ?? this.cfg.pricing.reasoning,
        out.usage,
      );
      return { ...out, model, latencyMs: Date.now() - started, estimatedCostUsd: cost };
    } catch (e) {
      throw classifyGroqError(e);
    }
  }

  private async complete(body: Record<string, unknown>, opts: LlmCallOptions) {
    const { data, headers } = await this.send(body, opts);
    const r = data as {
      choices: Array<{
        finish_reason: string | null;
        message: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
      usage?: Usage;
    };
    const rateLimit = parseRateLimit(headers);
    const choice = r.choices[0];
    if (!choice)
      throw new LlmError('provider returned no choices', 'invalid_response', { retryable: false });
    const toolCalls: LlmToolCall[] = (choice.message.tool_calls ?? []).map((c) => ({
      id: c.id,
      name: c.function.name,
      arguments: c.function.arguments ?? '',
    }));
    return {
      content: choice.message.content ?? null,
      toolCalls,
      finishReason: finish(choice.finish_reason),
      usage: {
        inputTokens: r.usage?.prompt_tokens ?? 0,
        outputTokens: r.usage?.completion_tokens ?? 0,
      },
      ...(rateLimit ? { rateLimit } : {}),
    };
  }

  /** The SDK call, also returning response headers (rate-limit state) when the client can provide them. */
  private async send(
    body: Record<string, unknown>,
    opts: LlmCallOptions,
  ): Promise<{ data: unknown; headers?: { get(name: string): string | null } }> {
    const p = this.client.chat.completions.create(body, {
      signal: opts.signal,
    }) as Promise<unknown> & {
      withResponse?: () => Promise<{
        data: unknown;
        response: { headers: { get(n: string): string | null } };
      }>;
    };
    if (typeof p.withResponse === 'function') {
      const { data, response } = await p.withResponse();
      return { data, headers: response.headers };
    }
    return { data: await p };
  }

  private async stream(body: Record<string, unknown>, opts: LlmCallOptions) {
    const s = (await this.client.chat.completions.create(
      { ...body, stream: true },
      { signal: opts.signal },
    )) as AsyncIterable<{
      choices: Array<{
        finish_reason?: string | null;
        delta: {
          content?: string | null;
          tool_calls?: Array<{
            index: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      x_groq?: { usage?: Usage; error?: string | null } | null;
      usage?: Usage;
    }>;
    let content = '';
    let reason: string | null = null;
    let usage: Usage;
    const calls = new Map<number, LlmToolCall>();
    for await (const chunk of s) {
      if (chunk.x_groq?.error)
        throw new LlmError(`stream aborted by provider: ${chunk.x_groq.error}`, 'server');
      usage = chunk.x_groq?.usage ?? chunk.usage ?? usage;
      const c = chunk.choices[0];
      if (!c) continue;
      if (c.delta.content) {
        content += c.delta.content;
        opts.onTextDelta?.(c.delta.content);
      }
      for (const tc of c.delta.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (c.finish_reason) reason = c.finish_reason;
    }
    return {
      content: content || null,
      toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, v]) => v),
      finishReason: finish(reason),
      usage: {
        inputTokens: usage?.prompt_tokens ?? 0,
        outputTokens: usage?.completion_tokens ?? 0,
      },
    };
  }

  /**
   * Startup validation: configured model ids must exist and be active. Tool-calling support is
   * not exposed by the models API, so `probeToolCalling` verifies it with one tiny live request.
   */
  async validateModels(): Promise<
    Array<{ profile: ModelProfile; model: string; available: boolean }>
  > {
    const list = await this.client.models.list().catch((e) => {
      throw classifyGroqError(e);
    });
    const ids = new Map(list.data.map((m) => [m.id, m.active !== false]));
    return (Object.entries(this.cfg.models) as Array<[ModelProfile, string | undefined]>)
      .filter((e): e is [ModelProfile, string] => typeof e[1] === 'string')
      .map(([profile, model]) => ({
        profile,
        model,
        available: ids.get(model) === true,
      }));
  }

  async probeToolCalling(profile: ModelProfile): Promise<boolean> {
    const r = await this.chat({
      profile,
      maxOutputTokens: 64,
      temperature: 0,
      messages: [{ role: 'user', content: 'Call the tool "ping" with no arguments.' }],
      tools: [
        {
          name: 'ping',
          description: 'Returns pong.',
          parameters: { type: 'object', properties: {} },
        },
      ],
    });
    return r.toolCalls.some((c) => c.name === 'ping');
  }
}
