// Entrim through its OpenAI-compatible endpoint. Paid per token from prepaid credits.
// https://docs.entrim.ai/model-api/api-reference/chat-completions (read 2026-12-01)
import { LlmError, type Pricing } from './index.js';
import type { OpenAiCompatibleConfig } from './openai.js';

export interface EntrimConfig {
  /** Up to and including `/v1`. */
  baseUrl: string;
  apiKey: string;
  model: string;
  pricing: Pricing;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export function entrimConfig(c: EntrimConfig): OpenAiCompatibleConfig {
  return {
    name: 'entrim',
    baseUrl: c.baseUrl.replace(/\/$/, ''),
    apiKey: c.apiKey,
    models: { fast: c.model, reasoning: c.model },
    pricing: c.pricing,
    timeoutMs: c.timeoutMs,
    fetch: c.fetch,
    nullContentAsEmpty: true,
    // what the API reference lists; parallel_tool_calls is not among them
    supports: { toolChoice: true, reasoningEffort: true, responseFormat: true, streamUsage: true },
    // Neither of these is a mistake in the request, so another provider takes over: out of credits or over a spending
    // limit (the status is not documented, hence the wording check), and a model this key is not served (documented:
    // a 400 pointing to /v1/models). Left as bad requests, the first provider's would reach the chat as a failure.
    classify: (f) => {
      const said = `${f.code} ${f.message}`;
      const unpaid =
        f.status === 402 ||
        ([400, 403, 429].includes(f.status) && /budget|credit|balance|spend/i.test(said));
      const unserved = [400, 404].includes(f.status) && /\/v1\/models|invalid model/i.test(said);
      if (!unpaid && !unserved) return undefined;
      return new LlmError(
        `entrim cannot serve this call (${unpaid ? 'billing' : 'model not available'}): ${f.message}`,
        'auth',
        { status: f.status, code: f.code, retryable: false },
      );
    },
  };
}
