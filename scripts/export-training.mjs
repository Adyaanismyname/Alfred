#!/usr/bin/env node
// Training-data export: one JSON line per agent run, built from what Alfred already stores
// (run_messages = exact prompts/replies/tool calls/tool results, tool_calls = outcome of each call,
// task_events = which model produced each reply). Writes nothing to the database.
//   DATABASE_URL=... node scripts/export-training.mjs [--since 2026-12-01] > alfred-training.jsonl
//
// The file contains message bodies (emails, calendar, ...): keep it private, never commit it.
//
// How to turn a line into training examples: every assistant message is ONE example.
//   input  = messages.slice(0, step.at)      target = messages[step.at]
// so a prompt that makes Alfred call three tools gives four examples (three tool steps + the final reply),
// each labelled by the call(s) made at that step, not by the prompt as a whole.
import { createPrisma } from '../packages/database/dist/index.js';

export const META_TOOLS = new Set(['use_tools']); // Alfred's catalog loader: not an action, usually not a label

const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null; // malformed model output: kept raw in messages, never trained on as a valid call
  }
};

/** Pure: rows in, one training record out. `models` is the model of each reply in order (or null). */
export function toRecord(run, msgs, toolCalls, models) {
  const byId = new Map(toolCalls.map((t) => [t.providerCallId, t]));
  const messages = msgs.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.toolCalls ? { tool_calls: m.toolCalls } : {}),
    ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
  }));
  let reply = 0;
  const steps = [];
  msgs.forEach((m, at) => {
    if (m.role !== 'assistant') return;
    const calls = (m.toolCalls ?? []).map((c) => {
      const row = byId.get(c.id);
      const args = parse(c.arguments);
      return {
        id: c.id,
        name: c.name,
        args,
        // null = never ran: denied, invalid arguments, waiting for approval, or the use_tools loader
        outcome: row?.outcome ?? null,
        sideEffect: row?.sideEffect ?? null,
        meta: META_TOOLS.has(c.name),
        validJson: args !== null,
      };
    });
    steps.push({ at, model: models?.[reply++] ?? null, final: calls.length === 0, calls });
  });
  return {
    runId: run.id,
    at: run.createdAt,
    origin: run.origin,
    status: run.status,
    conversationId: run.conversationId,
    messages,
    steps,
  };
}

async function main() {
  const i = process.argv.indexOf('--since');
  const since = i > 0 ? new Date(process.argv[i + 1]) : undefined;
  if (since && Number.isNaN(+since)) throw new Error('--since needs a date, e.g. 2026-12-01');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is empty');
  const prisma = createPrisma(url);
  try {
    const runs = await prisma.agentRun.findMany({
      where: since ? { createdAt: { gte: since } } : {},
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        origin: true,
        status: true,
        conversationId: true,
        messages: { orderBy: { seq: 'asc' } },
        toolCalls: { select: { providerCallId: true, outcome: true, sideEffect: true } },
        task: {
          select: {
            events: {
              where: { type: 'agent.llm' },
              orderBy: { id: 'asc' },
              select: { data: true },
            },
          },
        },
      },
    });
    for (const r of runs) {
      if (r.messages.length === 0) continue;
      const replies = r.messages.filter((m) => m.role === 'assistant').length;
      const evs = r.task?.events ?? [];
      // One agent.llm event per reply; if they do not line up (retries, resumes) say "unknown" rather than guess.
      const models = evs.length === replies ? evs.map((e) => e.data?.model ?? null) : null;
      process.stdout.write(JSON.stringify(toRecord(r, r.messages, r.toolCalls, models)) + '\n');
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
