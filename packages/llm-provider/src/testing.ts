import {
  LlmError,
  type LlmCallOptions,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
} from './index.js';

export type ResolvedStep =
  | { text: string; toolCalls?: undefined }
  | { text?: string; toolCalls: Array<{ id?: string; name: string; arguments: unknown }> }
  | { error: LlmError };
export type ScriptStep = ResolvedStep | ((req: LlmRequest) => ResolvedStep);

/**
 * Deterministic scripted provider for tests and the explicit offline demo.
 * It is NOT a production provider and never pretends to be one (name = "mock").
 */
export class ScriptedProvider implements LlmProvider {
  readonly name = 'mock';
  readonly requests: LlmRequest[] = [];
  private i = 0;
  private n = 0;
  constructor(
    private readonly steps: ScriptStep[],
    private readonly costPerCallUsd = 0,
  ) {}

  async chat(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResponse> {
    if (opts.signal?.aborted) throw new LlmError('cancelled', 'cancelled');
    this.requests.push(structuredClone(req));
    const raw = this.steps[this.i++];
    if (!raw) throw new Error('ScriptedProvider: script exhausted');
    const step: ResolvedStep = typeof raw === 'function' ? raw(req) : raw;
    if ('error' in step) throw step.error;
    const toolCalls: LlmToolCall[] = (step.toolCalls ?? []).map((c) => ({
      id: c.id ?? `call_${++this.n}`,
      name: c.name,
      arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments),
    }));
    if (step.text) opts.onTextDelta?.(step.text);
    return {
      content: step.text ?? null,
      toolCalls,
      finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      usage: { inputTokens: 100, outputTokens: 20 },
      model: 'scripted',
      latencyMs: 1,
      estimatedCostUsd: this.costPerCallUsd,
    };
  }
}
