import { describe, expect, it } from 'vitest';
import {
  agentLimitsEnv,
  apiEnv,
  embeddingsEnv,
  limitsFromEnv,
  mcpServerEnv,
  parseEnv,
} from './index.js';
import { AgentLimits } from '@alfred/contracts';

const long = 'x'.repeat(32);

describe('parseEnv', () => {
  it('reports every problem by variable name and never echoes values', () => {
    const run = () => parseEnv(apiEnv, { API_OWNER_TOKEN: 'short-secret-value' });
    expect(run).toThrow(/API_OWNER_TOKEN/);
    expect(run).toThrow(/DATABASE_URL/);
    expect(run).toThrow(/REDIS_URL/);
    try {
      run();
    } catch (e) {
      expect(String(e)).not.toContain('short-secret-value');
    }
  });

  it('applies documented defaults and parses lists', () => {
    const e = parseEnv(mcpServerEnv, {
      MCP_AUTH_TOKEN: long,
      APPROVAL_SIGNING_SECRET: long,
      DATABASE_URL: 'postgresql://x',
    });
    expect(e.MCP_PORT).toBe(3100);
    expect(e.MCP_ALLOWED_HOSTS).toContain('mcp-server');
  });

  it('maps AGENT_* env to limits, falling back to contract defaults', () => {
    const env = parseEnv(agentLimitsEnv, { AGENT_MAX_ITERATIONS: '5', AGENT_MAX_COST_USD: '0.25' });
    const limits = AgentLimits.parse(limitsFromEnv(env));
    expect(limits).toMatchObject({ maxIterations: 5, maxCostUsd: 0.25, maxToolCalls: 30 });
  });

  it('embeddings are all-or-nothing: no half-configured third-party endpoint', () => {
    expect(parseEnv(embeddingsEnv, {})).toEqual({});
    expect(() =>
      parseEnv(embeddingsEnv, { EMBEDDINGS_BASE_URL: 'https://api.example.com/v1' }),
    ).toThrow(/together/);
    expect(
      parseEnv(embeddingsEnv, {
        EMBEDDINGS_BASE_URL: 'https://api.example.com/v1',
        EMBEDDINGS_MODEL: 'm',
      }),
    ).toMatchObject({ EMBEDDINGS_MODEL: 'm' });
  });

  it('treats empty strings (as passed by docker compose for unset variables) as unset', () => {
    expect(parseEnv(embeddingsEnv, { EMBEDDINGS_BASE_URL: '', EMBEDDINGS_MODEL: '' })).toEqual({});
    const l = parseEnv(agentLimitsEnv, { AGENT_MAX_ITERATIONS: '', AGENT_MAX_COST_USD: '' });
    expect(limitsFromEnv(l)).toEqual({});
  });
});
