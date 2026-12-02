// Composition root for inference: which providers exist, in what order, each behind its own gate.
// A new OpenAI-compatible provider is one more entry in PROVIDERS; the agent loop never learns about it.
import type { z } from 'zod';
import type { cloudflareEnv, entrimEnv, groqEnv, llmRoutingEnv } from '@alfred/config';
import {
  cloudflareProvider,
  entrimConfig,
  FailoverProvider,
  GatedProvider,
  NeuronBudgetProvider,
  OpenAiCompatibleProvider,
  RateLimitGate,
  RetryingProvider,
  type GateOptions,
  type LlmProvider,
  type ModelProfile,
  type RateStateStore,
  type Route,
  type UsageStore,
} from '@alfred/llm-provider';
import { GroqProvider, type GroqLike } from '@alfred/llm-provider/groq';
import type { Logger } from '@alfred/observability';

export type LlmEnv = z.infer<typeof groqEnv> &
  z.infer<typeof cloudflareEnv> &
  z.infer<typeof entrimEnv> &
  z.infer<typeof llmRoutingEnv> & { LLM_BACKGROUND_RESERVE: number };

export interface LlmDeps {
  /** Shared rate state for one `provider:model`. */
  rateStore(route: string): RateStateStore;
  usage: UsageStore;
  log: Logger;
  /** Test seams. */
  groqClient?: GroqLike;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Cloudflare's free allowance per account per day. LLM_FREE_ONLY refuses a budget above it. */
export const CLOUDFLARE_FREE_NEURONS = 10_000;
const PROFILES: ModelProfile[] = ['fast', 'reasoning', 'chat'];

/** One gate per model of a provider, since limits are per model. */
function perModel(
  provider: string,
  inner: LlmProvider,
  model: (p: ModelProfile) => string,
  env: LlmEnv,
  d: LlmDeps,
  capacity: GateOptions,
) {
  const gates = new Map<string, { gate: RateLimitGate; llm: LlmProvider }>();
  for (const m of new Set(PROFILES.map(model))) {
    const gate = new RateLimitGate(d.rateStore(`${provider}:${m}`), {
      ...capacity,
      reserve: env.LLM_BACKGROUND_RESERVE,
      expectedOutputTokens: env.LLM_ROUTING_EXPECTED_OUTPUT_TOKENS,
      now: d.now,
      sleep: d.sleep,
      onWait: (i) =>
        d.log.info({ ...i, provider, model: m }, 'LLM call waiting for rate-limit capacity'),
    });
    gates.set(m, { gate, llm: new GatedProvider(inner, gate) });
  }
  return {
    provider,
    model,
    gate: (p: ModelProfile) => gates.get(model(p))!.gate,
    llm: {
      name: provider,
      chat: (req, opts) => gates.get(model(req.profile))!.llm.chat(req, opts),
    } satisfies LlmProvider,
  };
}

function groqRoute(env: LlmEnv, d: LlmDeps, only?: { model: string; in: number; out: number }) {
  const price = (i: number, o: number) => ({ inputPerMTokUsd: i, outputPerMTokUsd: o });
  // `chat` is a separate model only when configured as one; otherwise it shares `reasoning` and its prices.
  const chat =
    env.GROQ_MODEL_CHAT && env.GROQ_MODEL_CHAT !== env.GROQ_MODEL_REASONING
      ? env.GROQ_MODEL_CHAT
      : undefined;
  if (
    !only &&
    chat &&
    (env.GROQ_PRICE_CHAT_INPUT_PER_MTOK === undefined ||
      env.GROQ_PRICE_CHAT_OUTPUT_PER_MTOK === undefined)
  )
    throw new Error(
      'GROQ_MODEL_CHAT is a different model from GROQ_MODEL_REASONING, so GROQ_PRICE_CHAT_INPUT_PER_MTOK and GROQ_PRICE_CHAT_OUTPUT_PER_MTOK are required',
    );
  const models = only
    ? { fast: only.model, reasoning: only.model }
    : {
        fast: env.GROQ_MODEL_FAST,
        reasoning: env.GROQ_MODEL_REASONING,
        ...(chat ? { chat } : {}),
      };
  const groq = new GroqProvider({
    apiKey: env.GROQ_API_KEY,
    models,
    pricing: only
      ? { fast: price(only.in, only.out), reasoning: price(only.in, only.out) }
      : {
          fast: price(env.GROQ_PRICE_FAST_INPUT_PER_MTOK, env.GROQ_PRICE_FAST_OUTPUT_PER_MTOK),
          reasoning: price(
            env.GROQ_PRICE_REASONING_INPUT_PER_MTOK,
            env.GROQ_PRICE_REASONING_OUTPUT_PER_MTOK,
          ),
          ...(chat
            ? {
                chat: price(
                  env.GROQ_PRICE_CHAT_INPUT_PER_MTOK!,
                  env.GROQ_PRICE_CHAT_OUTPUT_PER_MTOK!,
                ),
              }
            : {}),
        },
    timeoutMs: env.GROQ_REQUEST_TIMEOUT_MS,
    client: d.groqClient,
  });
  const model = (p: ModelProfile) => models[p as 'fast'] ?? models.reasoning;
  const route = perModel('groq', groq, model, env, d, {
    limits: {
      rpm: env.GROQ_LIMIT_RPM,
      rpd: env.GROQ_LIMIT_RPD,
      tpm: env.GROQ_LIMIT_TPM,
      tpd: env.GROQ_LIMIT_TPD,
    },
    maxRequestTokens: env.GROQ_MAX_REQUEST_TOKENS,
    expectedLatencyMs: env.GROQ_EXPECTED_LATENCY_MS,
  });
  return { groq, route: route satisfies Route };
}

/**
 * One route per account and model: the first account's main model then its cheaper one, then the same on the backup
 * account. An account's models draw on its one allowance; the two accounts share nothing.
 */
function cloudflareRoutes(env: LlmEnv, d: LlmDeps): Route[] {
  if (!env.CLOUDFLARE_ENABLED) {
    d.log.warn('cloudflare is listed as a provider but CLOUDFLARE_ENABLED is not true: skipped');
    return [];
  }
  // Every request carries chat history and memory, so there is no "non-private" request to send without consent.
  if (!env.CLOUDFLARE_ALLOW_PRIVATE_DATA) {
    d.log.warn(
      'cloudflare is NOT used: requests carry your chat history, memory, mail and LMS data. Set CLOUDFLARE_ALLOW_PRIVATE_DATA=true to allow sending them to Cloudflare',
    );
    return [];
  }
  const need = <K extends keyof LlmEnv>(k: K) => {
    const v = env[k];
    if (v === undefined || v === '') throw new Error(`CLOUDFLARE_ENABLED=true needs ${String(k)}`);
    return v as NonNullable<LlmEnv[K]>;
  };
  const limit = env.CLOUDFLARE_DAILY_NEURON_BUDGET;
  if (env.LLM_FREE_ONLY && limit > CLOUDFLARE_FREE_NEURONS)
    throw new Error(
      `LLM_FREE_ONLY=true: CLOUDFLARE_DAILY_NEURON_BUDGET may not exceed the free ${CLOUDFLARE_FREE_NEURONS}`,
    );
  const accounts = [
    {
      name: 'cloudflare',
      accountId: need('CLOUDFLARE_ACCOUNT_ID'),
      apiToken: need('CLOUDFLARE_API_TOKEN'),
    },
  ];
  if (env.CLOUDFLARE_BACKUP_ACCOUNT_ID || env.CLOUDFLARE_BACKUP_API_TOKEN) {
    const accountId = need('CLOUDFLARE_BACKUP_ACCOUNT_ID');
    if (accountId.toLowerCase() === accounts[0]!.accountId.toLowerCase())
      throw new Error(
        'CLOUDFLARE_BACKUP_ACCOUNT_ID must be a different account: the same one would be given a second budget',
      );
    accounts.push({
      name: 'cloudflare-backup',
      accountId,
      apiToken: need('CLOUDFLARE_BACKUP_API_TOKEN'),
    });
  }
  return accounts.flatMap(({ name, accountId, apiToken }) => {
    const allocation = d.rateStore(name); // a refusal is about the account, so both its models share it
    const route = (model: string, perMInput: number, perMOutput: number, share: number): Route => {
      const base = perModel(
        name,
        cloudflareProvider({
          accountId,
          apiToken,
          model,
          timeoutMs: env.CLOUDFLARE_REQUEST_TIMEOUT_MS,
          thinking: env.CLOUDFLARE_THINKING,
          fetch: d.fetch,
        }),
        () => model,
        env,
        d,
        { expectedLatencyMs: env.CLOUDFLARE_EXPECTED_LATENCY_MS },
      );
      const budget = new NeuronBudgetProvider(base.llm, d.usage, {
        route: name, // one allowance for the account, whichever model spends it
        limit,
        share,
        reserve: env.LLM_BACKGROUND_RESERVE,
        neuronsPerMInput: perMInput,
        neuronsPerMOutput: perMOutput,
        allocation,
        now: d.now,
      });
      return {
        ...base,
        llm: budget,
        hasRoom: (req, priority) => budget.hasRoom(req, priority),
        neurons: (e) => budget.expected(e),
      };
    };
    const small = env.CLOUDFLARE_MODEL_SMALL;
    const large = route(
      need('CLOUDFLARE_MODEL_CHAT'),
      need('CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS'),
      need('CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS'),
      small ? env.CLOUDFLARE_LARGE_MODEL_SHARE : 1,
    );
    if (!small) return [large];
    return [
      large,
      route(
        small,
        need('CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS'),
        need('CLOUDFLARE_SMALL_NEURONS_PER_M_OUTPUT_TOKENS'),
        1,
      ),
    ];
  });
}

/** One paid route. No allowance is tracked here: prepaid credits and Entrim's spending limit are the cap. */
function entrimRoutes(env: LlmEnv, d: LlmDeps): Route[] {
  if (!env.ENTRIM_ENABLED) {
    d.log.warn('entrim is listed as a provider but ENTRIM_ENABLED is not true: skipped');
    return [];
  }
  if (!env.ENTRIM_ALLOW_PRIVATE_DATA) {
    d.log.warn(
      'entrim is NOT used: requests carry your chat history, memory, mail and LMS data. Set ENTRIM_ALLOW_PRIVATE_DATA=true to allow sending them to Entrim',
    );
    return [];
  }
  if (env.LLM_FREE_ONLY)
    throw new Error(
      'Entrim bills per token: set LLM_FREE_ONLY=false to allow it, or ENTRIM_ENABLED=false',
    );
  const need = <K extends keyof LlmEnv>(k: K) => {
    const v = env[k];
    if (v === undefined || v === '') throw new Error(`ENTRIM_ENABLED=true needs ${String(k)}`);
    return v as NonNullable<LlmEnv[K]>;
  };
  const model = need('ENTRIM_MODEL');
  const entrim = new OpenAiCompatibleProvider(
    entrimConfig({
      baseUrl: env.ENTRIM_BASE_URL,
      apiKey: need('ENTRIM_API_KEY'),
      model,
      pricing: {
        inputPerMTokUsd: need('ENTRIM_PRICE_INPUT_PER_MTOK'),
        outputPerMTokUsd: need('ENTRIM_PRICE_OUTPUT_PER_MTOK'),
      },
      timeoutMs: env.ENTRIM_REQUEST_TIMEOUT_MS,
      fetch: d.fetch,
    }),
  );
  return [
    perModel('entrim', entrim, () => model, env, d, {
      expectedLatencyMs: env.ENTRIM_EXPECTED_LATENCY_MS,
    }),
  ];
}

export async function buildLlm(env: LlmEnv, d: LlmDeps) {
  const order = [
    ...new Set(
      [env.LLM_PROVIDER_PRIMARY, ...env.LLM_PROVIDER_FALLBACKS.split(',')]
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (env.LLM_PROVIDER_TOOLS)
    d.log.warn(
      'LLM_PROVIDER_TOOLS is ignored: calls are routed by capacity, preferring LLM_PROVIDER_PRIMARY',
    );
  // a provider that was only named there stays available as a fallback
  const tools = env.LLM_PROVIDER_TOOLS?.trim();
  if (tools && !order.includes(tools)) order.push(tools);
  const main = groqRoute(env, d);
  // A second Groq model, tried whenever the main one has no capacity (Groq limits each model separately).
  let spare: ReturnType<typeof groqRoute> | undefined;
  if (env.GROQ_MODEL_FALLBACK && order.includes('groq')) {
    if (
      env.GROQ_PRICE_FALLBACK_INPUT_PER_MTOK === undefined ||
      env.GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK === undefined
    )
      throw new Error(
        'GROQ_MODEL_FALLBACK needs GROQ_PRICE_FALLBACK_INPUT_PER_MTOK and GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK',
      );
    spare = groqRoute(env, d, {
      model: env.GROQ_MODEL_FALLBACK,
      in: env.GROQ_PRICE_FALLBACK_INPUT_PER_MTOK,
      out: env.GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK,
    });
  }
  const PROVIDERS: Record<string, () => Route[]> = {
    groq: () => [main.route, ...(spare ? [spare.route] : [])],
    cloudflare: () => cloudflareRoutes(env, d),
    entrim: () => entrimRoutes(env, d),
  };
  const routes = order.flatMap((name) => {
    const make = PROVIDERS[name];
    if (!make)
      throw new Error(
        `unknown inference provider "${name}" (known: ${Object.keys(PROVIDERS).join(', ')})`,
      );
    return make();
  });
  if (env.CLOUDFLARE_ENABLED && !order.includes('cloudflare'))
    d.log.warn('CLOUDFLARE_ENABLED=true but no LLM_PROVIDER_* setting names cloudflare');
  if (env.ENTRIM_ENABLED && !order.includes('entrim'))
    d.log.warn('ENTRIM_ENABLED=true but no LLM_PROVIDER_* setting names entrim');
  if (!routes.length) throw new Error('no usable inference provider: see the warnings above');

  // Refuse to start on a model Groq does not list. If Groq itself is unreachable, start anyway when another
  // provider can serve meanwhile.
  for (const g of [order.includes('groq') ? main : undefined, spare]) {
    if (!g) continue;
    const listed = await g.groq.validateModels().catch((e: unknown) => {
      if (!routes.some((r) => r.provider !== 'groq')) throw e;
      d.log.warn({ err: String(e) }, 'Groq model list unavailable: models not validated');
      return [];
    });
    const missing = listed.filter((m) => !m.available);
    if (missing.length)
      throw new Error(
        `Groq does not list these configured models as active: ${missing.map((m) => `${m.profile}=${m.model}`).join(', ')}`,
      );
  }

  const router = new FailoverProvider(routes, {
    stats: d.usage,
    preferMs: env.LLM_ROUTING_PREFER_PRIMARY_MS,
    maxWaitMs: env.LLM_ROUTING_MAX_WAIT_MS,
    midTaskWaitMs: env.LLM_ROUTING_MID_TASK_MAX_WAIT_MS,
    maxBackgroundWaitMs: env.LLM_ROUTING_BACKGROUND_MAX_WAIT_MS,
    now: d.now,
    onSwitch: (s) => d.log.warn(s, 'inference provider passed over'),
    onRouted: (r) =>
      d.log.info(
        {
          provider: r.provider,
          model: r.model,
          ...r.routing,
          inputTokens: r.usage.inputTokens,
          cachedInputTokens: r.usage.cachedInputTokens,
          outputTokens: r.usage.outputTokens,
          neurons: r.neurons,
          latencyMs: r.latencyMs,
          waitedMs: r.waitedMs ?? 0,
        },
        'inference routed',
      ),
  });
  const llm = new RetryingProvider(router, {
    maxAttempts: 4,
    baseDelayMs: 500,
    maxDelayMs: 20_000,
    sleep: d.sleep,
    // A rate-limit wait must be visible: it looks exactly like a slow model from the outside.
    onRetry: (i) => d.log.warn(i, 'LLM call retrying'),
  });
  return { llm, routes, groq: order.includes('groq') ? main.groq : undefined };
}
