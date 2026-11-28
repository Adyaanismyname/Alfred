// A provider for any OpenAI-compatible chat completions endpoint (Cloudflare today; the registry can add others).
// Only request fields an endpoint is known to accept are sent: unknown ones are rejected or silently ignored.
import {
  estimateCostUsd,
  LlmError,
  type LlmCallOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type LlmUsage,
  type ModelProfile,
  type Pricing,
} from './index.js';

export interface OpenAiCompatibleConfig {
  name: string;
  /** Up to and including `/v1`. */
  baseUrl: string;
  apiKey: string;
  models: Record<'fast' | 'reasoning', string> & { chat?: string };
  /** USD per 1M tokens; unset = estimated cost 0. */
  pricing?: Pricing;
  timeoutMs?: number;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** `content: null` on an assistant message with tool calls is sent as '' (some schemas have no null). */
  nullContentAsEmpty?: boolean;
  supports?: {
    toolChoice?: boolean;
    parallelToolCalls?: boolean;
    reasoningEffort?: boolean;
    responseFormat?: boolean;
    streamUsage?: boolean;
  };
  /** Vendor extensions merged into every request body. */
  extraBody?: Record<string, unknown>;
  /** Vendor error codes; return undefined for the generic HTTP mapping. */
  classify?: (e: HttpFailure) => LlmError | undefined;
  /** Test seam. */
  fetch?: typeof fetch;
}

export interface HttpFailure {
  status: number;
  code?: string;
  message: string;
  retryAfterMs?: number;
}

export function toOpenAiMessages(messages: LlmMessage[], nullContentAsEmpty = false): unknown[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content ?? (nullContentAsEmpty ? '' : null),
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

export type WireUsage =
  | {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number } | null;
      completion_tokens_details?: { reasoning_tokens?: number } | null;
    }
  | null
  | undefined;

export function toUsage(u: WireUsage): LlmUsage {
  const reasoning = u?.completion_tokens_details?.reasoning_tokens;
  const cached = u?.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens: u?.prompt_tokens ?? 0,
    outputTokens: u?.completion_tokens ?? 0,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
}

export const finishReason = (r: string | null | undefined): LlmResponse['finishReason'] =>
  r === 'stop' || r === 'tool_calls' || r === 'length' ? r : 'other';

const invalid = (what: string) => new LlmError(what, 'invalid_response', { retryable: false });

interface WireToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: unknown };
}
const argsText = (a: unknown) =>
  typeof a === 'string' ? a : a === undefined || a === null ? '' : JSON.stringify(a);

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;
  constructor(private readonly cfg: OpenAiCompatibleConfig) {
    this.name = cfg.name;
  }

  model(profile: ModelProfile): string {
    return this.cfg.models[profile] ?? this.cfg.models.reasoning;
  }

  body(req: LlmRequest, stream: boolean): Record<string, unknown> {
    const s = this.cfg.supports ?? {};
    return {
      model: this.model(req.profile),
      messages: toOpenAiMessages(req.messages, this.cfg.nullContentAsEmpty),
      [this.cfg.maxTokensField ?? 'max_tokens']: req.maxOutputTokens,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.reasoningEffort && s.reasoningEffort
        ? { reasoning_effort: req.reasoningEffort }
        : {}),
      ...(req.jsonSchema && s.responseFormat
        ? { response_format: { type: 'json_schema', json_schema: req.jsonSchema } }
        : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
            ...(s.toolChoice ? { tool_choice: 'auto' } : {}),
            ...(s.parallelToolCalls ? { parallel_tool_calls: req.parallelToolCalls ?? true } : {}),
          }
        : {}),
      ...(stream
        ? { stream: true, ...(s.streamUsage ? { stream_options: { include_usage: true } } : {}) }
        : {}),
      ...this.cfg.extraBody,
    };
  }

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs ?? 60_000);
    try {
      const res = await (this.cfg.fetch ?? fetch)(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.cfg.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(this.body(req, Boolean(opts.onTextDelta))),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      });
      if (!res.ok) throw await this.failure(res);
      const out = opts.onTextDelta
        ? await this.stream(res, opts.onTextDelta)
        : await this.complete(res);
      return {
        ...out,
        model: this.model(req.profile),
        latencyMs: Date.now() - started,
        estimatedCostUsd: this.cfg.pricing ? estimateCostUsd(this.cfg.pricing, out.usage) : 0,
      };
    } catch (e) {
      if (opts.signal?.aborted) throw new LlmError('request cancelled', 'cancelled', { cause: e });
      if (e instanceof LlmError) throw e;
      if (timeout.aborted) throw new LlmError('provider timeout', 'timeout', { cause: e });
      if (e instanceof SyntaxError) throw invalid('provider returned malformed JSON');
      throw new LlmError('provider connection error', 'connection', { cause: e });
    }
  }

  private async failure(res: Response): Promise<LlmError> {
    type E = { code?: string | number; message?: string };
    const body = (await res.json().catch(() => ({}))) as { errors?: E[]; error?: E | string };
    const err = body.errors?.[0] ?? (typeof body.error === 'object' ? body.error : undefined);
    const ra = Number(res.headers.get('retry-after'));
    const f: HttpFailure = {
      status: res.status,
      code: err?.code === undefined ? undefined : String(err.code),
      message: String(err?.message ?? (typeof body.error === 'string' ? body.error : '')).slice(
        0,
        200,
      ),
      retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
    };
    return this.cfg.classify?.(f) ?? classifyHttp(this.name, f);
  }

  private async complete(res: Response) {
    const r = (await res.json()) as {
      choices?: Array<{
        finish_reason?: string | null;
        message?: { content?: string | null; tool_calls?: WireToolCall[] | null };
      }>;
      usage?: WireUsage;
    };
    const choice = r.choices?.[0];
    if (!choice?.message) throw invalid('provider returned no choices');
    const raw = choice.message.tool_calls ?? [];
    if (!Array.isArray(raw)) throw invalid('provider returned malformed tool calls');
    // A call with a bad name or arguments is passed on: the harness validates it and tells the model.
    const toolCalls: LlmToolCall[] = raw.map((c) => ({
      id: c.id ?? '',
      name: c.function?.name ?? '',
      arguments: argsText(c.function?.arguments),
    }));
    return {
      content: choice.message.content || null,
      toolCalls,
      finishReason: finishReason(choice.finish_reason),
      usage: toUsage(r.usage),
    };
  }

  /** Server-sent events: `data: {json}` lines, ending with `data: [DONE]`. */
  private async stream(res: Response, onTextDelta: (d: string) => void) {
    if (!res.body) throw invalid('provider returned no stream');
    let content = '';
    let reason: string | null = null;
    let usage: WireUsage;
    const calls = new Map<number, LlmToolCall>();
    let buffer = '';
    const decoder = new TextDecoder();
    const take = (line: string) => {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') return;
      const chunk = JSON.parse(data) as {
        choices?: Array<{
          finish_reason?: string | null;
          delta?: { content?: string | null; tool_calls?: WireToolCall[] };
        }>;
        usage?: WireUsage;
      };
      usage = chunk.usage ?? usage;
      const c = chunk.choices?.[0];
      if (!c) return;
      if (c.delta?.content) {
        content += c.delta.content;
        onTextDelta(c.delta.content);
      }
      for (const tc of c.delta?.tool_calls ?? []) {
        const i = tc.index ?? calls.size;
        const cur = calls.get(i) ?? { id: '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        cur.arguments += argsText(tc.function?.arguments);
        calls.set(i, cur);
      }
      if (c.finish_reason) reason = c.finish_reason;
    };
    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      lines.forEach(take);
    }
    take(buffer);
    // A connection that closes early looks like a short answer: refuse it.
    if (!reason) throw new LlmError('provider stream ended early', 'server');
    return {
      content: content || null,
      toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, v]) => v),
      finishReason: finishReason(reason),
      usage: toUsage(usage),
    };
  }
}

export function classifyHttp(name: string, f: HttpFailure): LlmError {
  const { status } = f;
  const opts = { status, code: f.code };
  const text = `${name} ${status}${f.code ? ` (${f.code})` : ''}: ${f.message}`;
  if (status === 429)
    return new LlmError(text, 'rate_limit', { ...opts, retryAfterMs: f.retryAfterMs });
  if (status === 401 || status === 403)
    return new LlmError(text, 'auth', { ...opts, retryable: false });
  if (status === 408) return new LlmError(text, 'timeout', opts);
  if (status >= 500) return new LlmError(text, 'server', opts);
  return new LlmError(text, 'bad_request', { ...opts, retryable: false });
}
