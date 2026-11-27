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

export const databaseEnv = z.object({ DATABASE_URL: z.string().min(1) });

export const groqEnv = z.object({
  GROQ_API_KEY: z.string().min(1),
  /** No default model on purpose: models get retired. Set both explicitly. */
  GROQ_MODEL_FAST: z.string().min(1),
  GROQ_MODEL_REASONING: z.string().min(1),
  /** USD per 1M tokens for each profile; required so spend limits are meaningful. */
  GROQ_PRICE_FAST_INPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_FAST_OUTPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_REASONING_INPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_PRICE_REASONING_OUTPUT_PER_MTOK: z.coerce.number().min(0),
  GROQ_REQUEST_TIMEOUT_MS: num(60_000),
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
