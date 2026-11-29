// Cloudflare Workers AI through its OpenAI-compatible endpoint.
// https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/ (errors: .../platform/errors/)
import { LlmError } from './index.js';
import { OpenAiCompatibleProvider, type OpenAiCompatibleConfig } from './openai.js';
import { msToUtcMidnight } from './quota.js';

export interface CloudflareConfig {
  accountId: string;
  apiToken: string;
  model: string;
  timeoutMs?: number;
  /** 'off' = ask a reasoning model not to think first. Accepted keys depend on the model's chat template. */
  thinking?: 'default' | 'off';
  fetch?: typeof fetch;
}

/** The daily free allocation is used up (resets 00:00 UTC). */
export const CF_ALLOCATION_USED = '3036';
/** Production sends this one for the same thing; the errors page lists 3036. */
const CF_ALLOCATION_USED_ALSO = '4006';
const CF_OUT_OF_CAPACITY = '3040';

export function cloudflareConfig(c: CloudflareConfig): OpenAiCompatibleConfig {
  return {
    name: 'cloudflare',
    baseUrl: `https://api.cloudflare.com/client/v4/accounts/${c.accountId}/ai/v1`,
    apiKey: c.apiToken,
    models: { fast: c.model, reasoning: c.model },
    timeoutMs: c.timeoutMs,
    fetch: c.fetch,
    // The least that every model's published schema takes (read for gpt-oss-120b and glm-4.7-flash): max_tokens
    // (gpt-oss defaults it to 256; glm calls it deprecated but lists it), never null content, and no tool_choice,
    // parallel_tool_calls, reasoning_effort or stream_options. `pnpm eval:providers` probes the live endpoint.
    maxTokensField: 'max_tokens',
    nullContentAsEmpty: true,
    supports: { responseFormat: true },
    // Answer "out of capacity" at once instead of queueing: another provider can take the call.
    extraBody: {
      options: { rejectIfBusy: true },
      ...(c.thinking === 'off' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    },
    classify: (f) => {
      if (f.code === CF_ALLOCATION_USED || f.code === CF_ALLOCATION_USED_ALSO)
        return new LlmError('cloudflare daily free allocation used up', 'rate_limit', {
          status: f.status,
          code: CF_ALLOCATION_USED, // the one code the budget watches for
          retryAfterMs: msToUtcMidnight(Date.now()),
        });
      if (f.code === CF_OUT_OF_CAPACITY)
        return new LlmError('cloudflare out of capacity', 'rate_limit', {
          status: f.status,
          code: f.code,
          retryAfterMs: f.retryAfterMs ?? 15_000,
        });
      return undefined;
    },
  };
}

export const cloudflareProvider = (c: CloudflareConfig) =>
  new OpenAiCompatibleProvider(cloudflareConfig(c));
