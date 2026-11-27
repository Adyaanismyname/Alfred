/**
 * End-to-end demonstration of the agent execution path:
 *   user message -> LLM -> tool call -> permission engine -> MCP client -> MCP server (HTTP) -> result -> LLM
 * including the approval pause/resume for a side-effecting tool.
 *
 * Needs a running MCP server (see README). Uses Groq when GROQ_API_KEY is set; otherwise a SCRIPTED
 * offline LLM, which is printed loudly so it can never be mistaken for a real model.
 */
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import {
  agentLimitsEnv,
  baseEnv,
  groqEnv,
  limitsFromEnv,
  mcpClientEnv,
  parseEnv,
} from '@alfred/config';
import { AgentLimits, type ApprovalGrant } from '@alfred/contracts';
import { runAgent, type AgentOutcome } from '@alfred/agent-core';
import { RetryingProvider, type LlmProvider } from '@alfred/llm-provider';
import { GroqProvider } from '@alfred/llm-provider/groq';
import { ScriptedProvider } from '@alfred/llm-provider/testing';
import { McpToolClient } from '@alfred/mcp-client';
import { DefaultPermissionEngine, defaultRegistry, issueGrant } from '@alfred/permissions';

const env = parseEnv(
  baseEnv
    .extend(mcpClientEnv.shape)
    .extend(agentLimitsEnv.shape)
    .extend({ APPROVAL_SIGNING_SECRET: z.string().min(32), GROQ_API_KEY: z.string().optional() }),
);
const autoApprove = process.argv.includes('--auto-approve');
const message =
  process.argv
    .slice(2)
    .filter((a) => !a.startsWith('--'))
    .join(' ') ||
  'What time is it for me, and send a note to supervisor@example.edu saying I will be late.';

function buildLlm(): { llm: LlmProvider; label: string } {
  if (env.GROQ_API_KEY) {
    const g = parseEnv(groqEnv);
    const provider = new GroqProvider({
      apiKey: g.GROQ_API_KEY,
      models: { fast: g.GROQ_MODEL_FAST, reasoning: g.GROQ_MODEL_REASONING },
      pricing: {
        fast: {
          inputPerMTokUsd: g.GROQ_PRICE_FAST_INPUT_PER_MTOK,
          outputPerMTokUsd: g.GROQ_PRICE_FAST_OUTPUT_PER_MTOK,
        },
        reasoning: {
          inputPerMTokUsd: g.GROQ_PRICE_REASONING_INPUT_PER_MTOK,
          outputPerMTokUsd: g.GROQ_PRICE_REASONING_OUTPUT_PER_MTOK,
        },
      },
      timeoutMs: g.GROQ_REQUEST_TIMEOUT_MS,
    });
    return {
      llm: new RetryingProvider(provider, { maxAttempts: 4, baseDelayMs: 500, maxDelayMs: 15_000 }),
      label: 'Groq (live)',
    };
  }
  const scripted = new ScriptedProvider([
    {
      toolCalls: [
        { name: 'system_get_time', arguments: {} },
        {
          name: 'demo_send_note',
          arguments: { recipient: 'supervisor@example.edu', text: 'I will be late.' },
        },
      ],
    },
    (req) => ({
      text: `(scripted) Done. Tool results the model saw: ${req.messages.filter((m) => m.role === 'tool').length}.`,
    }),
  ]);
  return { llm: scripted, label: '*** OFFLINE SCRIPTED LLM — NOT A REAL MODEL ***' };
}

async function main() {
  const { llm, label } = buildLlm();
  console.log(`LLM: ${label}\nUser: ${message}\n`);
  const tools = new McpToolClient({ url: env.MCP_SERVER_URL, token: env.MCP_AUTH_TOKEN });
  const deps = {
    llm,
    tools,
    registry: defaultRegistry,
    permissions: new DefaultPermissionEngine(defaultRegistry, env.APPROVAL_SIGNING_SECRET),
    limits: AgentLimits.parse(limitsFromEnv(env)),
    onEvent: (e: { type: string }) => console.log('  event:', JSON.stringify(e)),
  };
  const base = {
    runId: crypto.randomUUID(),
    correlationId: crypto.randomUUID(),
    principal: { userId: 'owner', origin: 'system' as const, permissions: [] },
    profile: 'fast' as const,
  };

  try {
    let out: AgentOutcome = await runAgent({ ...base, userMessage: message }, deps);
    const grants: ApprovalGrant[] = [];
    const rejectedToolCallIds: string[] = [];
    while (out.status === 'waiting_approval') {
      for (const p of out.pending) {
        console.log(
          `\nAPPROVAL REQUIRED: ${p.tool}\n${JSON.stringify(p.args, null, 2)}\n(bound to action hash ${p.actionHash.slice(0, 12)}…)`,
        );
        let yes = autoApprove;
        if (!autoApprove) {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          yes =
            (await rl.question('Approve this exact action? [y/N] ')).trim().toLowerCase() === 'y';
          rl.close();
        }
        if (!yes) rejectedToolCallIds.push(p.toolCallId);
        else
          grants.push(
            issueGrant(env.APPROVAL_SIGNING_SECRET, {
              tool: p.tool,
              account: 'default',
              args: p.args,
              ttlMs: 5 * 60_000,
            }),
          );
      }
      out = await runAgent(
        {
          ...base,
          priorMessages: out.messages,
          grants,
          rejectedToolCallIds,
          carriedStats: out.stats,
        },
        deps,
      );
    }
    console.log(
      '\nOutcome:',
      out.status,
      out.status === 'completed' ? `\n${out.text}` : '',
      '\nStats:',
      JSON.stringify(out.stats),
    );
  } finally {
    await tools.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
