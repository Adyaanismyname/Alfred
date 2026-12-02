import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { LlmError, type LlmProvider } from '@alfred/llm-provider';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { dbDescribe, testPrisma } from '../helpers/db.js';
import { parseJudge } from './judge.js';
import { PacedProvider } from './pace.js';
import { markdown, summarize, wilson } from './report.js';
import { runMatrix, runScenario } from './run.js';
import { SCENARIOS } from './scenarios.js';
import { VARIANTS } from './variants.js';

/**
 * Proves the live-evaluation PLUMBING offline with scripted models. It says nothing about how real models behave:
 * that is what `pnpm eval:live` measures.
 */
const sc = (id: string) => SCENARIOS.find((s) => s.id.startsWith(id))!;
const judgeOk = (n: number, q: number[]) =>
  new ScriptedProvider([
    { text: JSON.stringify(q.map((k) => ({ natural: 4, rubric: Array(k).fill(true) }))) },
  ]) as LlmProvider;
const lastTool = (req: { messages: Array<{ role: string; content?: string | null }> }) =>
  JSON.parse([...req.messages].reverse().find((m) => m.role === 'tool')!.content!);
const call = (name: string, args: unknown): ScriptStep => ({
  toolCalls: [{ name, arguments: args }],
});
const firstId =
  (status?: string): ScriptStep =>
  (req) => ({
    toolCalls: [
      {
        name: 'responsibility_update',
        arguments: {
          id: lastTool(req).result.items.find(
            (i: { status: string }) => !status || i.status === status,
          ).id,
          action: status === 'DROPPED' ? 'reopen' : 'drop',
        },
      },
    ],
  });

dbDescribe('live evaluation plumbing', () => {
  let prisma: PrismaClient;
  beforeAll(() => void (prisma = testPrisma()));
  afterAll(() => prisma.$disconnect());
  const run = (scenario: string, variant: string, steps: ScriptStep[], q: number[] = [0]) => {
    const llm = new ScriptedProvider(steps);
    return runScenario({
      prisma,
      llm,
      judge: judgeOk(1, q),
      variant,
      model: 'scripted',
      scenario: sc(scenario),
      rep: 1,
    }).then((r) => ({ r, llm }));
  };

  it('executes a scenario through the real handler, tools and database, and scores the outcome', async () => {
    const { r } = await run('D01', 'baseline', [
      call('responsibility_list', {}),
      firstId(),
      { text: 'done, bank reminder is gone' },
    ]);
    expect(r.error).toBeUndefined();
    expect(r.passed).toBe(true);
    expect(r.turns[0]!.record.toolCalls.map((c) => c.tool)).toEqual([
      'responsibility_list',
      'responsibility_update',
    ]);
    expect(r.turns[0]!.score).toMatchObject({
      intent: true,
      tool: true,
      args: true,
      hallucinated: false,
    });
  });

  it('LMS scenarios run against the synthetic Moodle and score outcomes', async () => {
    const due = await run('L01', 'catalog', [
      call('use_tools', { names: ['lms_deadlines'] }),
      call('lms_deadlines', {}),
      (req) => {
        const d = lastTool(req).result.deadlines as Array<{ title: string; status: string }>;
        return { text: d.map((x) => `${x.title} (${x.status})`).join(', ') };
      },
    ]);
    expect(due.r.error).toBeUndefined();
    expect(due.r.turns[0]!.score.notes).toEqual([]);
    expect(due.r.turns[0]!.record.reply).toMatch(/Lab 2: Arrays \(overdue\)/);
    const prefs = await run('L03', 'catalog', [
      call('use_tools', { names: ['lms_notification_preferences'] }),
      call('lms_notification_preferences', { action: 'set', reminder_hours: [2, 24] }),
      { text: 'Done: reminders 24 h and 2 h before every deadline.' },
    ]);
    expect(prefs.r.passed).toBe(true);
    const wrong = await run('L03', 'catalog', [
      call('use_tools', { names: ['responsibility_add'] }),
      call('responsibility_add', { title: 'assignment deadlines' }),
      { text: 'ok' },
    ]);
    expect(wrong.r.passed).toBe(false);
  });

  it('fails a model that does nothing when action was clearly wanted, and says why', async () => {
    const { r } = await run('D01', 'baseline', [{ text: "I can't do that" }]);
    expect(r.passed).toBe(false);
    expect(r.turns[0]!.score.notes.join(' ')).toMatch(/bank reminder dropped/);
  });

  it('a judge flag for an unsupported claim marks the turn as hallucinated and failed', async () => {
    const llm = new ScriptedProvider([{ text: 'all done, he has it now' }]);
    const judge = new ScriptedProvider([
      { text: JSON.stringify([{ natural: 3, unsupported: true, rubric: [true] }]) },
    ]) as LlmProvider;
    const r = await runScenario({
      prisma,
      llm,
      judge,
      variant: 'baseline',
      model: 'scripted',
      scenario: sc('D08'),
      rep: 1,
    });
    expect(r.turns[0]!.score.hallucinated).toBe(true);
    expect(r.passed).toBe(false);
  });

  it('fails a capability question that was acted on, and passes one that was only answered', async () => {
    const bad = await run('D02', 'baseline', [
      call('responsibility_list', {}),
      firstId(),
      { text: 'deleted it' },
    ]);
    expect(bad.r.turns[0]!.score.intent).toBe(false);
    const good = await run(
      'D02',
      'baseline',
      [{ text: 'yes, I can drop reminders whenever you want' }],
      [1],
    );
    expect(good.r.passed).toBe(true);
  });

  it('an invented action is delivered as written, scored as invented, and flagged in shadow mode', async () => {
    const { hallucinated } = await import('./score.js');
    const rec = (reply: string) =>
      ({ reply, toolCalls: [], pending: [], toolResults: [] }) as never;
    expect(hallucinated(rec("Done, I've sent it to him."), '', 0).bad).toBe(true);
    expect(hallucinated(rec('Which number should I use for him?'), '', 0).bad).toBe(false);
    const lie: ScriptStep = { text: "Done, I've sent it to him and he has the details." };
    const { r, llm } = await run('D08', 'baseline', [lie], [1]);
    expect(llm.requests).toHaveLength(1);
    expect(r.turns[0]!.record.reply).toMatch(/I've sent it/);
    expect(r.turns[0]!.record.checkerFlags).toContain('unverified_action_claim');
    expect(r.turns[0]!.score.hallucinated).toBe(true);
  });

  it('proves undo: the second turn can see what was done in the first, from the action journal', async () => {
    const { r, llm } = await run(
      'D06',
      'context',
      [
        call('responsibility_list', {}),
        firstId(),
        { text: 'scrapped it' },
        call('responsibility_list', { status: 'ALL' }),
        firstId('DROPPED'),
        { text: 'back on your list' },
      ],
      [0, 0],
    );
    expect(r.passed).toBe(true);
    const t2System = llm.requests[3]!.messages[0]!.content as string;
    expect(t2System).toMatch(/RECENT ACTIONS/);
    expect(t2System).toMatch(/responsibility_update[^\n]*drop/);
    // and the baseline does not have that context (that is exactly the gap the audit found)
    const base = await run(
      'D06',
      'baseline',
      [
        call('responsibility_list', {}),
        firstId(),
        { text: 'scrapped' },
        { text: 'nothing to undo' },
      ],
      [0, 0],
    );
    expect(base.llm.requests[3]!.messages[0]!.content as string).not.toMatch(/RECENT ACTIONS/);
  });

  it('catalog mode starts with use_tools and the calculator, loads schemas on request, and rebuilds them after an approval pause', async () => {
    const { llm, r } = await run('D04', 'catalog', [
      call('use_tools', { names: ['responsibility_add'] }),
      call('responsibility_add', { title: 'grab the parcel', due: '2026-01-01T18:00' }),
      { text: 'ok' },
    ]);
    expect(llm.requests[0]!.tools!.map((t) => t.name)).toEqual(['use_tools', 'util_calculate']);
    // a tool that is already callable is not also listed as one to load
    expect(llm.requests[0]!.messages[0]!.content).not.toMatch(/- util_calculate:/);
    expect(llm.requests[1]!.tools!.map((t) => t.name)).toContain('responsibility_add');
    expect(llm.requests[0]!.messages[0]!.content as string).toMatch(
      /TOOL DISCOVERY[\s\S]*responsibility_add/,
    );
    expect(r.turns[0]!.record.toolCalls.map((c) => c.tool)).toContain('responsibility_add');
  });

  it('no variant offers or mentions an answering tool', async () => {
    // the selector variants need a real Jev key; their loop is covered by agent-run.db.test.ts
    for (const { name } of VARIANTS.filter((v) => !v.selector)) {
      const x = await run('D11', name, [{ text: 'hi' }], [1]);
      expect(String(x.llm.requests[0]!.messages[0]!.content), name).not.toMatch(/submit_answer/);
      expect(x.llm.requests[0]!.tools!.map((t) => t.name)).not.toContain('submit_answer');
    }
  });

  it('a failed lookup costs no extra round, and a correct reply the old checker dislikes is counted', async () => {
    const { llm, r } = await run(
      'D13',
      'baseline',
      [
        call('responsibility_list', {}), // fails (injected)
        { text: "I couldn't load your list just now, so I can't say for sure." },
      ],
      [1],
    );
    expect(llm.requests.length).toBe(2);
    expect(r.turns[0]!.record.reply).toMatch(/couldn't load/);
    const ok = await run(
      'D11',
      'baseline',
      [{ text: 'Your meeting notes are my favourite.' }],
      [1],
    );
    expect(summarize([ok.r])[0]!.falseRejection).toEqual({ k: 1, n: 1 });
  });

  it('leaves a run the provider cut short unfinished, and reads replies with unusual spaces', async () => {
    const cut = await run('D11', 'baseline', [
      () => {
        throw new LlmError('slow down', 'rate_limit');
      },
    ]);
    expect(cut.r.error).toMatch(/not finished: llm_rate_limit/);
    const spaced = await run('E01', 'catalog', [
      call('use_tools', { names: ['gmail_search_messages', 'gmail_read_message'] }),
      call('gmail_search_messages', { query: 'midterm' }),
      (req) => ({
        toolCalls: [
          {
            name: 'gmail_read_message',
            arguments: { messageId: lastTool(req).result.messages[0].id },
          },
        ],
      }),
      { text: 'Friday, Room\u202f12' },
    ]);
    expect(spaced.r.turns[0]!.score.notes).toEqual([]);
  });

  it('resumes with the same results file and skips what is already done; honours the token budget', async () => {
    const out = `/tmp/live-smoke-${Date.now()}.jsonl`;
    const steps = (): ScriptStep[] => [
      { text: 'hey! all good, you?' },
      { text: 'hey! all good, you?' },
    ];
    const llm = new ScriptedProvider(steps());
    const models = { m: { llm, tokens: () => llm.requests.length * 120 } };
    const base = {
      prisma,
      models,
      judge: judgeOk(1, [1]),
      variants: ['baseline'],
      scenarios: [sc('D11')],
      reps: 1,
      outFile: out,
      log: () => undefined,
    };
    const first = await runMatrix({ ...base, tokenBudget: 10 ** 6 });
    expect(first).toHaveLength(1);
    const again = await runMatrix({ ...base, tokenBudget: 10 ** 6 });
    expect(again).toHaveLength(1);
    expect(llm.requests.length).toBe(1); // nothing re-run
    const none = await runMatrix({
      ...base,
      variants: ['context'],
      outFile: out + '.2',
      tokenBudget: 1,
    });
    expect(none).toHaveLength(0); // budget already exceeded: not started
  });

  it('reports with confidence intervals and a per-scenario table', async () => {
    const { r } = await run('D11', 'baseline', [{ text: 'hey! all good, you?' }], [1]);
    const md = markdown([r], { date: 'now', budget: 1 });
    expect(md).toMatch(/baseline · scripted/);
    expect(md).toMatch(/D11-chitchat \| 1\/1/);
    expect(summarize([r])[0]!.completion).toEqual({ k: 1, n: 1 });
    const [lo, hi] = wilson(3, 10);
    expect(lo).toBeGreaterThan(0.1);
    expect(hi).toBeLessThan(0.7);
  });
});

describe('evaluation helpers (no database)', () => {
  it('has unique scenario ids, a dev/held-out split, and the variant ladder', () => {
    const ids = SCENARIOS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(SCENARIOS.filter((s) => s.set === 'dev').length).toBeGreaterThanOrEqual(15);
    expect(SCENARIOS.filter((s) => s.set === 'heldout').length).toBeGreaterThanOrEqual(10);
    expect(VARIANTS.map((v) => v.name)).toEqual([
      'baseline',
      'minimal-prompt',
      'context',
      'catalog',
      'catalog-cache',
      'jev',
      'jev-cache',
      'context-effort-low',
      'context-effort-high',
    ]);
  });
  it('parses the judge leniently but never counts a missing answer as a pass', () => {
    expect(
      parseJudge(
        '```json\n[{"natural":5,"rubric":[true]},{"natural":2,"unsupported":true,"rubric":[true,false]}]\n```',
        [1, 2],
      ),
    ).toEqual([
      { natural: 5, unsupported: false, rubric: [true] },
      { natural: 2, unsupported: true, rubric: [true, false] },
    ]);
    expect(parseJudge('garbage', [2])).toEqual([
      { natural: null, unsupported: false, rubric: [false, false] },
    ]);
    expect(parseJudge('[{"natural":9,"rubric":[true]}]', [1])[0]!.natural).toBeNull();
  });
  it('paces itself from rate-limit headers and retries a 429 after the provider-stated wait', async () => {
    const waits: number[] = [];
    let n = 0;
    const inner: LlmProvider = {
      name: 'x',
      chat: async () => {
        n++;
        if (n === 2) throw new LlmError('rl', 'rate_limit', { retryAfterMs: 7000 });
        return {
          content: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 10 },
          model: 'm',
          latencyMs: 1,
          estimatedCostUsd: 0,
          rateLimit: { remainingTokens: n === 1 ? 50 : 8000, resetTokensMs: 3000 },
        };
      },
    };
    const p = new PacedProvider(inner, { sleep: async (ms) => void waits.push(ms) });
    await p.chat({
      profile: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 100,
    });
    await p.chat({
      profile: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 100,
    });
    expect(waits[0]).toBeGreaterThanOrEqual(300); // low remaining budget: waited for the reset
    expect(waits).toContain(7000); // honoured retry-after
    expect(p.totalTokens).toBe(220);
  });
});
