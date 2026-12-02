import { z } from 'zod';

/** Parse env against a schema; throws one readable error listing every problem. */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  env: NodeJS.ProcessEnv = process.env,
): z.infer<S> {
  // Compose passes unset variables as empty strings; treat those as unset.
  const present = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ''),
  );
  const r = schema.safeParse(present);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return r.data;
}

const num = (def?: number) => z.coerce.number().default(def as number);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const baseEnv = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  USER_TIMEZONE: z.string().default('Asia/Karachi'),
});

export const mcpClientEnv = z.object({
  MCP_SERVER_URL: z.url(),
  MCP_AUTH_TOKEN: z.string().min(32, 'MCP_AUTH_TOKEN must be >= 32 chars'),
});

export const mcpServerEnv = z.object({
  MCP_PORT: num(3100),
  DATABASE_URL: z.string().min(1),
  MCP_AUTH_TOKEN: z.string().min(32, 'MCP_AUTH_TOKEN must be >= 32 chars'),
  /** Test stubs (demo_send_note...). Never enable on a real deployment: they pretend to act. */
  ENABLE_DEMO_TOOLS: bool.default(false),
  /** Let Alfred message OTHER people on WhatsApp (always with your approval). Raises the account risk: see docs/WHATSAPP.md. */
  WHATSAPP_ALLOW_THIRD_PARTY: bool.default(false),
  WHATSAPP_THIRD_PARTY_DAILY_LIMIT: num(10),
  /** Stored files (downloads, uploads, reports): largest single file, total storage, days a download is kept. */
  ARTIFACT_MAX_MB: num(25),
  ARTIFACT_QUOTA_MB: num(500),
  ARTIFACT_RETENTION_DAYS: num(30),
  /** Secret shared with the backend to verify approval grants. */
  APPROVAL_SIGNING_SECRET: z.string().min(32, 'APPROVAL_SIGNING_SECRET must be >= 32 chars'),
  /** Comma-separated Host headers accepted by the MCP server (DNS-rebinding guard). */
  MCP_ALLOWED_HOSTS: z
    .string()
    .default('mcp-server,localhost,127.0.0.1')
    .transform((s) =>
      s
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean),
    ),
});

/** `openssl rand -base64 32`: must decode to exactly 32 bytes, or sealing fails at startup instead of here. */
export const credentialKey = z.string().refine((s) => Buffer.from(s, 'base64').length === 32, {
  message: 'must be 32 random bytes in base64; generate it with: openssl rand -base64 32',
});

/**
 * Google (Gmail) for the MCP server. All four set = Gmail tools on; none set = off. The redirect URI is the API's
 * public callback, e.g. https://alfred.example.com/v1/integrations/google/callback, registered in Google Cloud.
 */
export const googleEnv = z
  .object({
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    GOOGLE_REDIRECT_URI: z.url().optional(),
    /** `openssl rand -base64 32`. Seals OAuth tokens in Postgres. */
    CREDENTIAL_ENCRYPTION_KEY: credentialKey.optional(),
  })
  .refine(
    (e) =>
      [e.GOOGLE_CLIENT_ID, e.GOOGLE_CLIENT_SECRET, e.GOOGLE_REDIRECT_URI].every(Boolean) ===
        [e.GOOGLE_CLIENT_ID, e.GOOGLE_CLIENT_SECRET, e.GOOGLE_REDIRECT_URI].some(Boolean) &&
      (!e.GOOGLE_CLIENT_ID || Boolean(e.CREDENTIAL_ENCRYPTION_KEY)),
    'Gmail needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and CREDENTIAL_ENCRYPTION_KEY together',
  );

/** LMS sync timing, also needed by the agent worker (which schedules the sync but never sees credentials). */
export const lmsScheduleEnv = z.object({
  LMS_ENABLED: bool.default(false),
  /** Background sync period. At least 10 minutes: be gentle with the university's server. */
  LMS_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(10).max(1440).default(30),
});

/**
 * Moodle LMS for the MCP server (the only process that holds LMS credentials). Either LMS_TOKEN (a token you
 * provisioned yourself) or LMS_USERNAME + LMS_PASSWORD (exchanged for a mobile-app token, which is cached sealed).
 */
/** The isolated CLI runner (apps/cli-runner): the only process holding CLI credentials such as GH_TOKEN. */
export const cliRunnerEnv = z.object({
  CLI_RUNNER_PORT: num(3200),
  CLI_RUNNER_TOKEN: z.string().min(32, 'CLI_RUNNER_TOKEN must be >= 32 chars'),
  CLI_RUNNER_CONCURRENCY: num(2),
  /** State-changing commands are refused here too unless enabled (defense in depth behind owner approval). */
  CLI_ALLOW_WRITES: bool.default(false),
  GH_TOKEN: z.string().min(20).optional(),
});

/** mcp-server side of the CLI tools. */
export const cliClientEnv = z
  .object({
    CLI_ENABLED: bool.default(false),
    CLI_RUNNER_URL: z.url().default('http://cli-runner:3200'),
    CLI_RUNNER_TOKEN: z.string().min(32, 'CLI_RUNNER_TOKEN must be >= 32 chars').optional(),
    /** Offer cli_execute_write (each call still needs the owner's approval of the exact command). */
    CLI_ALLOW_WRITES: bool.default(false),
  })
  .refine((e) => !e.CLI_ENABLED || e.CLI_RUNNER_TOKEN, 'CLI_ENABLED=true needs CLI_RUNNER_TOKEN');

/**
 * The isolated coding runner (apps/coding-runner, docs/CODING.md): the only process with a Claude credential. An API
 * key (billed per use) is the documented route for programs built on the Agent SDK; a subscription token from
 * `claude setup-token` needs an explicit acknowledgement (see docs/CODING.md, "Authentication").
 */
export const codingRunnerEnv = z
  .object({
    CODING_RUNNER_PORT: num(3400),
    CODING_RUNNER_TOKEN: z.string().min(32, 'CODING_RUNNER_TOKEN must be >= 32 chars'),
    CODING_WORKDIR: z.string().default('/work'),
    ANTHROPIC_API_KEY: z.string().min(20).optional(),
    CLAUDE_CODE_OAUTH_TOKEN: z.string().min(20).optional(),
    CODING_ACCEPT_SUBSCRIPTION_TERMS: bool.default(false),
    /** Read-only, repository-scoped GitHub token: clones private repositories and lets Claude use gh to read. */
    CODING_GITHUB_READ_TOKEN: z.string().min(20).optional(),
    CODING_MODEL: z.string().optional(),
    CODING_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    CODING_DISK_MB: z.coerce.number().int().min(1024).default(8192),
    CODING_WORKSPACE_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  })
  .refine(
    (e) => e.ANTHROPIC_API_KEY || e.CLAUDE_CODE_OAUTH_TOKEN,
    'set ANTHROPIC_API_KEY (or CLAUDE_CODE_OAUTH_TOKEN, see docs/CODING.md)',
  )
  .refine(
    (e) => e.ANTHROPIC_API_KEY || e.CODING_ACCEPT_SUBSCRIPTION_TERMS,
    'CLAUDE_CODE_OAUTH_TOKEN needs CODING_ACCEPT_SUBSCRIPTION_TERMS=true: read "Authentication" in docs/CODING.md first',
  );

/** Alfred's side of coding tasks: the worker runs turns, the MCP server offers the tools and opens pull requests. */
export const codingEnv = z
  .object({
    CODING_ENABLED: bool.default(false),
    CODING_RUNNER_URL: z.url().default('http://coding-runner:3400'),
    CODING_RUNNER_TOKEN: z.string().min(32, 'CODING_RUNNER_TOKEN must be >= 32 chars').optional(),
    /** Spending cap for one turn of work (Claude Code stops at it; the figure is Claude Code's estimate). */
    CODING_MAX_BUDGET_USD: z.coerce.number().positive().max(50).default(3),
    CODING_MAX_TURNS: z.coerce.number().int().min(5).max(500).default(80),
    CODING_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(240).default(45),
    CODING_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    /** Comma-separated OWNER/REPO list Alfred may delegate work on. Empty: any repository the runner can clone. */
    CODING_REPOS: z
      .string()
      .default('')
      .transform((s) =>
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    /** mcp-server only: pushes approved branches and opens pull requests (Contents + Pull requests: write). */
    CODING_GITHUB_TOKEN: z.string().min(20).optional(),
  })
  .refine(
    (e) => !e.CODING_ENABLED || e.CODING_RUNNER_TOKEN,
    'CODING_ENABLED=true needs CODING_RUNNER_TOKEN',
  );

export const lmsEnv = lmsScheduleEnv
  .extend({
    LMS_BASE_URL: z
      .url()
      .default('https://lms.nust.edu.pk')
      .refine((u) => u.startsWith('https://'), 'LMS_BASE_URL must use https://'),
    LMS_USERNAME: z.string().min(1).max(200).optional(),
    LMS_PASSWORD: z.string().min(1).max(500).optional(),
    LMS_TOKEN: z
      .string()
      .regex(/^[A-Za-z0-9]{16,128}$/, 'LMS_TOKEN must be the alphanumeric Moodle token')
      .optional(),
    CREDENTIAL_ENCRYPTION_KEY: credentialKey.optional(),
  })
  .refine(
    (e) => !e.LMS_ENABLED || Boolean(e.LMS_TOKEN) || Boolean(e.LMS_USERNAME && e.LMS_PASSWORD),
    'LMS_ENABLED=true needs LMS_TOKEN, or LMS_USERNAME and LMS_PASSWORD',
  )
  .refine(
    (e) => !e.LMS_ENABLED || Boolean(e.LMS_TOKEN) || Boolean(e.CREDENTIAL_ENCRYPTION_KEY),
    'LMS sign-in with a password needs CREDENTIAL_ENCRYPTION_KEY (the Moodle token is cached sealed)',
  );

/** Optional. Unset = no semantic search (text search still works). Text is sent to this host. */
export const embeddingsEnv = z
  .object({
    EMBEDDINGS_BASE_URL: z.url().optional(),
    EMBEDDINGS_API_KEY: z.string().optional(),
    EMBEDDINGS_MODEL: z.string().min(1).optional(),
  })
  .refine((e) => Boolean(e.EMBEDDINGS_BASE_URL) === Boolean(e.EMBEDDINGS_MODEL), {
    message: 'set EMBEDDINGS_BASE_URL and EMBEDDINGS_MODEL together',
  });

export const approvalEnv = z.object({
  APPROVAL_SIGNING_SECRET: z.string().min(32, 'APPROVAL_SIGNING_SECRET must be >= 32 chars'),
  /** How long a pending approval waits for you, in hours. */
  APPROVAL_TTL_HOURS: z.coerce.number().positive().default(24),
  /** How long an issued grant stays valid after you approve, in minutes. */
  APPROVAL_GRANT_TTL_MINUTES: z.coerce.number().positive().default(15),
});

/** Picking tools before the model is asked (docs/TOOL_SELECTION.md). Off unless every consent and setting is given. */
export const toolSelectorEnv = z.object({
  /** 'shadow' asks and records but changes nothing; 'on' replaces the tool catalog with the picked tools. */
  TOOL_SELECTOR: z.enum(['off', 'shadow', 'on']).default('off'),
  /** Consent to send the message, a few clipped earlier turns and tool names to OpenCode and TypeSafe. */
  TOOL_SELECTOR_ALLOW_PRIVATE_DATA: bool.default(false),
  OPENCODE_API_KEY: z.string().min(1).optional(),
  /** No default, like every model here. */
  TOOL_SELECTOR_MODEL: z.string().min(1).optional(),
  TOOL_SELECTOR_URL: z.url().default('https://opencode.ai/inference/systemone/v1/systemone'),
  TOOL_SELECTOR_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2500),
  TOOL_SELECTOR_DAILY_REQUESTS: z.coerce.number().int().min(0).default(500),
  /** After a billing warning switched the selector off: warnings older than this have been dealt with. */
  TOOL_SELECTOR_ACKNOWLEDGED: z.coerce.date().optional(),
  TOOL_SELECTOR_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
  TOOL_SELECTOR_BUDGET_TOKENS: z.coerce.number().int().min(0).default(1500),
  TOOL_SELECTOR_MAX_TOOLS: z.coerce.number().int().min(1).max(30).default(8),
});
export type ToolSelectorEnv = z.infer<typeof toolSelectorEnv>;

/** How the chat agent is assembled. The defaults are what the live evaluation (`pnpm eval:live`) supports. */
export const agentArchEnv = z.object({
  AGENT_SHADOW_CHECKS: bool.default(false),
  AGENT_TOOL_MODE: z.enum(['all', 'catalog']).default('all'),
  /** Catalog mode: tokens of tool definitions kept between messages of a conversation (0 = keep none). */
  AGENT_TOOL_CACHE_TOKENS: z.coerce.number().int().min(0).default(1200),
  /** Share of Groq's per-minute budget background runs (briefings, summaries) leave for the owner's requests. */
  LLM_BACKGROUND_RESERVE: z.coerce.number().min(0).max(0.9).default(0.3),
  AGENT_RECENT_ACTIONS: bool.default(false),
  /** Reasoning models only (GPT-OSS). Unset = the provider default. */
  AGENT_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).optional(),
});

export const databaseEnv = z.object({ DATABASE_URL: z.string().min(1) });

export const groqEnv = z.object({
  GROQ_API_KEY: z.string().min(1),
  /** No default model on purpose: models get retired. Set both explicitly. */
  GROQ_MODEL_FAST: z.string().min(1),
  GROQ_MODEL_REASONING: z.string().min(1),
  /** The model for live conversation with the owner. Unset = use GROQ_MODEL_REASONING. */
  GROQ_MODEL_CHAT: z.string().min(1).optional(),
  GROQ_PRICE_CHAT_INPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  GROQ_PRICE_CHAT_OUTPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  /** USD per 1M tokens for each profile; required so spend limits are meaningful. */
  GROQ_PRICE_FAST_INPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_FAST_OUTPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_REASONING_INPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_REASONING_OUTPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_REQUEST_TIMEOUT_MS: num(60_000),
  /**
   * Used for every profile while the main models are rate-limited (Groq limits are per model), e.g. a smaller model
   * with its own budget. Unset = no fallback: calls wait and retry. Needs its two prices.
   */
  GROQ_MODEL_FALLBACK: z.string().min(1).optional(),
  GROQ_PRICE_FALLBACK_INPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  GROQ_PRICE_FALLBACK_OUTPUT_PER_MTOK: z.coerce.number().min(0).optional(),
});

/** Which inference providers serve model calls, in order of preference (docs/PROVIDERS.md). */
export const llmRoutingEnv = z.object({
  LLM_PROVIDER_PRIMARY: z.string().min(1).default('groq'),
  /** Comma separated, tried in order when the providers before them cannot take a call. */
  LLM_PROVIDER_FALLBACKS: z.string().default(''),
  /** No longer used (routing is by capacity); read only to say so at startup. */
  LLM_PROVIDER_TOOLS: z.string().min(1).optional(),
  /** Refuse any configuration that would spend past a provider's free allowance. */
  LLM_FREE_ONLY: bool.default(true),
  /** The longest a chat call waits for rate-limit capacity. */
  LLM_ROUTING_MAX_WAIT_MS: num(20_000),
  /** The longest a background call waits for an earlier provider before using a later one. */
  /** A chat call's wait once its task has used tools (never less than LLM_ROUTING_MAX_WAIT_MS). */
  LLM_ROUTING_MID_TASK_MAX_WAIT_MS: num(40_000),
  LLM_ROUTING_BACKGROUND_MAX_WAIT_MS: num(60_000),
  /** Extra delay worth accepting to stay on an earlier provider instead of switching. */
  LLM_ROUTING_PREFER_PRIMARY_MS: num(2000),
  /** Reply size assumed until real calls have been measured. */
  LLM_ROUTING_EXPECTED_OUTPUT_TOKENS: num(400),
  /**
   * Groq's limits per model: free-plan values for gpt-oss-120b (console.groq.com/docs/rate-limits, read
   * 2026-11-29). The per-minute tokens and daily requests are replaced by what Groq's response headers report.
   */
  GROQ_LIMIT_RPM: num(30),
  GROQ_LIMIT_RPD: num(1000),
  GROQ_LIMIT_TPM: num(8000),
  GROQ_LIMIT_TPD: num(200_000),
  /** Requests estimated above this many tokens go to a later provider. Unset = whatever fits a minute. */
  GROQ_MAX_REQUEST_TOKENS: z.coerce.number().int().positive().optional(),
  /** Call latency assumed until real calls have been measured. */
  GROQ_EXPECTED_LATENCY_MS: num(1000),
  CLOUDFLARE_EXPECTED_LATENCY_MS: num(4000),
});

export const cloudflareEnv = z.object({
  CLOUDFLARE_ENABLED: bool.default(false),
  /** 'off' asks the model not to think before answering (chat_template_kwargs). Unset/'default' = send nothing. */
  CLOUDFLARE_THINKING: z.enum(['default', 'off']).default('default'),
  /** Consent to send chat history, memory, mail and LMS data to Cloudflare. Without it Cloudflare is not used. */
  CLOUDFLARE_ALLOW_PRIVATE_DATA: bool.default(false),
  CLOUDFLARE_ACCOUNT_ID: z
    .string()
    .regex(/^[A-Za-z0-9]{1,64}$/, 'CLOUDFLARE_ACCOUNT_ID is the hex id from the dashboard')
    .optional(),
  CLOUDFLARE_API_TOKEN: z.string().min(1).optional(),
  /** A second account, used when the first cannot take a call. Same models, rates and budget, counted separately. */
  CLOUDFLARE_BACKUP_ACCOUNT_ID: z
    .string()
    .regex(/^[A-Za-z0-9]{1,64}$/, 'CLOUDFLARE_BACKUP_ACCOUNT_ID is the hex id from the dashboard')
    .optional(),
  CLOUDFLARE_BACKUP_API_TOKEN: z.string().min(1).optional(),
  /** No default on purpose, like every model and price here. */
  CLOUDFLARE_MODEL_CHAT: z.string().min(1).optional(),
  CLOUDFLARE_NEURONS_PER_M_INPUT_TOKENS: z.coerce.number().positive().optional(),
  CLOUDFLARE_NEURONS_PER_M_OUTPUT_TOKENS: z.coerce.number().positive().optional(),
  /** A second, cheaper model on the same account and allowance (needs its own neuron rates). */
  CLOUDFLARE_MODEL_SMALL: z.string().min(1).optional(),
  CLOUDFLARE_SMALL_NEURONS_PER_M_INPUT_TOKENS: z.coerce.number().positive().optional(),
  CLOUDFLARE_SMALL_NEURONS_PER_M_OUTPUT_TOKENS: z.coerce.number().positive().optional(),
  /** With a second model: CLOUDFLARE_MODEL_CHAT is used while today's spend is within this share of the budget. */
  CLOUDFLARE_LARGE_MODEL_SHARE: z.coerce.number().min(0).max(1).default(0.5),
  /** Neurons Alfred may spend per UTC day: below the free 10,000 to leave room for estimation error. */
  CLOUDFLARE_DAILY_NEURON_BUDGET: z.coerce.number().int().min(0).default(9000),
  CLOUDFLARE_REQUEST_TIMEOUT_MS: num(60_000),
  /** Voice notes (whatsapp-gateway): a Whisper model taking `{ audio: base64 }`. Set = used instead of Groq's. */
  CLOUDFLARE_STT_MODEL: z.string().min(1).optional(),
});

/** Entrim (docs/PROVIDERS.md): paid per token, off unless enabled, consented to and LLM_FREE_ONLY=false. */
export const entrimEnv = z.object({
  ENTRIM_ENABLED: bool.default(false),
  /** Consent to send chat history, memory, mail and LMS data to Entrim. Without it Entrim is not used. */
  ENTRIM_ALLOW_PRIVATE_DATA: bool.default(false),
  ENTRIM_API_KEY: z.string().min(1).optional(),
  /** No default on purpose, like every model and price here. */
  ENTRIM_MODEL: z.string().min(1).optional(),
  ENTRIM_PRICE_INPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  ENTRIM_PRICE_OUTPUT_PER_MTOK: z.coerce.number().min(0).optional(),
  ENTRIM_BASE_URL: z.url().default('https://api.entrim.ai/v1'),
  ENTRIM_REQUEST_TIMEOUT_MS: num(60_000),
  ENTRIM_EXPECTED_LATENCY_MS: num(3000),
});

export const apiEnv = z.object({
  API_PORT: num(3000),
  API_OWNER_TOKEN: z.string().min(32, 'API_OWNER_TOKEN must be >= 32 chars'),
  OPENAPI_ENABLED: bool.default(true),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
});

export const agentLimitsEnv = z.object({
  AGENT_MAX_ITERATIONS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_CONTEXT_CHARS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_DURATION_MS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_COST_USD: z.coerce.number().positive().optional(),
  AGENT_MAX_PARALLEL_TOOLS: z.coerce.number().int().positive().optional(),
  AGENT_MAX_DELEGATION_DEPTH: z.coerce.number().int().min(0).optional(),
});

/** Map AGENT_* env to an AgentLimits input (undefined keys fall back to contract defaults). */
export function limitsFromEnv(e: z.infer<typeof agentLimitsEnv>) {
  const raw = {
    maxIterations: e.AGENT_MAX_ITERATIONS,
    maxToolCalls: e.AGENT_MAX_TOOL_CALLS,
    maxContextChars: e.AGENT_MAX_CONTEXT_CHARS,
    maxOutputTokens: e.AGENT_MAX_OUTPUT_TOKENS,
    maxDurationMs: e.AGENT_MAX_DURATION_MS,
    maxCostUsd: e.AGENT_MAX_COST_USD,
    maxParallelTools: e.AGENT_MAX_PARALLEL_TOOLS,
    maxDelegationDepth: e.AGENT_MAX_DELEGATION_DEPTH,
  };
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));
}

/**
 * WhatsApp is an UNOFFICIAL integration (docs/WHATSAPP.md). It stays off until you pick a provider AND say, in
 * writing, that you accept the risk to the account.
 */
export const whatsappEnv = z.object({
  WHATSAPP_PROVIDER: z.enum(['none', 'waha', 'baileys']).default('none'),
  WHATSAPP_ACCEPT_UNOFFICIAL_RISK: z.string().optional(),
  /** Your own phone number(s), e.g. +923001234567. Only these identities may talk to Alfred. */
  WHATSAPP_OWNER: z.string().optional(),
  /** Alfred runs on your own number and you talk to it in the "message yourself" chat. */
  WHATSAPP_SELF_CHAT: z.enum(['true', 'false']).default('false'),
  /** Temporarily log the ids of ignored senders so you can find your own LID. */
  WHATSAPP_DISCOVERY: z.enum(['true', 'false']).default('false'),
  WHATSAPP_WEBHOOK_PORT: num(3300),
  WHATSAPP_QUIET_MS: num(0),
  WHATSAPP_MAX_MESSAGE_AGE_MINUTES: num(30),
  WHATSAPP_VOICE_REPLIES: z.enum(['off', 'when_voice', 'always']).default('off'),
  /** Let a transcribed voice note approve an action. Off: speech-recognition mistakes must not authorise things. */
  WHATSAPP_ALLOW_VOICE_APPROVAL: z.enum(['true', 'false']).default('false'),
  /** Out-of-band alert (ntfy-style: POST with a text body) used when WhatsApp itself is down. */
  ALERT_WEBHOOK_URL: z.url().optional(),
  // WAHA (separate container) -------------------------------------------------
  WAHA_URL: z.string().default('http://waha:3000'),
  WAHA_API_KEY: z.string().optional(),
  WAHA_SESSION: z.string().default('default'),
  WHATSAPP_HOOK_HMAC_KEY: z.string().min(16).optional(),
  // Baileys (optional, not installed by default) -----------------------------
  /** `openssl rand -base64 32`. Seals the linked-device session stored in Postgres. */
  CREDENTIAL_ENCRYPTION_KEY: z.string().optional(),
  // Groq speech and vision (all optional; a capability without a model is simply off) ---
  GROQ_API_KEY: z.string().optional(),
  GROQ_STT_MODEL: z.string().optional(),
  GROQ_STT_LANGUAGE: z.string().optional(),
  GROQ_TTS_MODEL: z.string().optional(),
  GROQ_TTS_VOICE: z.string().optional(),
  GROQ_VISION_MODEL: z.string().optional(),
});
