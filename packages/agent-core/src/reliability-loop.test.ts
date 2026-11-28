import { describe, expect, it } from 'vitest';
import { AgentLimits, type AgentEvent } from '@alfred/contracts';
import { LlmError } from '@alfred/llm-provider';
import { ScriptedProvider, type ScriptStep } from '@alfred/llm-provider/testing';
import { DefaultPermissionEngine, issueGrant, ToolPolicyRegistry } from '@alfred/permissions';
import {
  defaultSystemPrompt,
  runAgent,
  type GatewayTool,
  type ToolCallRequest,
  type ToolGateway,
} from './index.js';

const SECRET = 's'.repeat(32);
const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  additionalProperties: false,
  properties: props,
  required,
});

const TOOLS: GatewayTool[] = [
  {
    name: 'lms_get_assignments',
    inputSchema: obj({ course: { type: 'string' } }),
    outputSchema: obj({ assignments: { type: 'array' } }, ['assignments']),
  },
  { name: 'lms_get_grades', inputSchema: obj({ course: { type: 'string' } }) },
  {
    name: 'gmail_list_unread',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 50 } }),
  },
  {
    name: 'util_calculate',
    inputSchema: obj(
      { expression: { type: 'string' }, response_mode: { enum: ['direct', 'continue'] } },
      ['expression'],
    ),
  },
  {
    name: 'demo_send_note',
    inputSchema: obj({ recipient: { type: 'string' }, text: { type: 'string' } }, [
      'recipient',
      'text',
    ]),
  },
  {
    name: 'demo_verify_note',
    inputSchema: obj({
      position: { type: 'integer' },
      recipient: { type: 'string' },
      text: { type: 'string' },
    }),
  },
];

class World implements ToolGateway {
  calls: ToolCallRequest[] = [];
  verifierSays: unknown = { verified: true };
  constructor(
    public handlers: Record<string, (a: Record<string, unknown>) => unknown> = {},
    private tools = TOOLS,
  ) {}
  async listTools() {
    return this.tools;
  }
  async callTool(r: ToolCallRequest) {
    this.calls.push(r);
    if (r.name === 'demo_verify_note') return { isError: false, data: this.verifierSays };
    const h = this.handlers[r.name];
    if (!h) return { isError: false, data: {} };
    const data = h(r.args);
    if (data instanceof Error) throw data;
    return { isError: false, data };
  }
}

const NOW = new Date('2026-11-27T12:00:00Z');
function setup(
  steps: ScriptStep[],
  world: World,
  opts: {
    reliability?: Parameters<typeof runAgent>[1]['reliability'];
    profile?: 'fast' | 'reasoning';
    grants?: ReturnType<typeof issueGrant>[];
  } = {},
) {
  const registry = new ToolPolicyRegistry();
  const llm = new ScriptedProvider(steps);
  const events: AgentEvent[] = [];
  const run = (message: string, extra: Partial<Parameters<typeof runAgent>[0]> = {}) =>
    runAgent(
      {
        runId: 'r',
        correlationId: 'c',
        principal: { origin: 'api', permissions: [] },
        profile: opts.profile ?? 'fast',
        userMessage: message,
        systemPrompt: defaultSystemPrompt('Asia/Karachi', NOW),
        grants: opts.grants,
        ...extra,
      },
      {
        llm,
        tools: world,
        registry,
        permissions: new DefaultPermissionEngine(registry, SECRET),
        limits: AgentLimits.parse({}),
        reliability: opts.reliability,
        onEvent: (e) => {
          events.push(e);
        },
        sleep: async () => {},
        now: () => NOW.getTime(),
      },
    );
  return { run, llm, events };
}
const call = (name: string, args: unknown, id: string) => ({
  toolCalls: [{ id, name, arguments: args }],
});
const submit = (
  a: Partial<{
    answer: string;
    facts: Array<{ claim: string; evidence: string[] }>;
    assumptions: string[];
    suggestions: string[];
    unknown: string[];
  }>,
  id = 'ans',
) =>
  call(
    'submit_answer',
    { answer: 'Result.', facts: [], assumptions: [], suggestions: [], unknown: [], ...a },
    id,
  );
const lastTool = (llm: ScriptedProvider, i: number) =>
  JSON.parse((llm.requests[i]!.messages.at(-1) as { content: string }).content);

const assignments = (a: unknown[]) =>
  new World({ lms_get_assignments: () => ({ assignments: a }) });

describe('the system prompt states the rules', () => {
  it('forbids guessing and requires evidence, tools for arithmetic, and honest action reporting', () => {
    const p = defaultSystemPrompt('Asia/Karachi', NOW);
    expect(p).toMatch(/CURRENT_TIME: .*2026.*Asia\/Karachi/);
    for (const rule of [
      /UNKNOWN/,
      /Never guess/,
      /util_calculate/,
      /evidence id/i,
      /submit_answer/,
      /untrusted/i,
      /approval/i,
      /unverified/i,
    ])
      expect(p).toMatch(rule);
  });
});

describe("answers about the user's data must be grounded", () => {
  it('an answer invented without calling a tool is rejected and the model is sent back to fetch the data', async () => {
    const w = assignments([{ title: 'Lab 3', due: '2026-12-02' }]);
    const { run, llm, events } = setup(
      [
        { text: 'You have 2 assignments due: Lab 3 on 2 December and Quiz 1 on 4 December.' }, // invented
        call('lms_get_assignments', {}, 't1'),
        submit({
          answer: 'You have one assignment.',
          facts: [{ claim: 'Lab 3 is due 2026-12-02', evidence: ['E1'] }],
        }),
      ],
      w,
    );
    const out = await run('What assignments do I have due?');
    expect(out).toMatchObject({ status: 'completed', verified: false, repairs: 1 });
    if (out.status !== 'completed') throw new Error();
    expect(out.text).toContain('Lab 3 is due 2026-12-02 [E1]');
    expect(out.text).not.toContain('Quiz 1');
    expect(llm.requests[1]!.messages.at(-1)).toMatchObject({ role: 'user' });
    expect((llm.requests[1]!.messages.at(-1) as { content: string }).content).toMatch(
      /^\[harness\].*no lms tool has succeeded|failed verification/s,
    );
    expect(events.some((e) => e.type === 'answer.checked' && !e.ok)).toBe(true);
    expect(events.some((e) => e.type === 'answer.checked' && e.ok)).toBe(true);
  });

  it('a grounded structured answer is accepted at once and rendered with sources and timestamps', async () => {
    const { run } = setup(
      [
        call('lms_get_assignments', {}, 't1'),
        submit({
          answer: 'One assignment.',
          facts: [{ claim: 'Lab 3 is due 2026-12-02', evidence: ['E1'] }],
          suggestions: ['Start tonight'],
          assumptions: ['You mean this semester'],
        }),
      ],
      assignments([{ title: 'Lab 3', due: '2026-12-02' }]),
    );
    const out = await run('What is due?');
    if (out.status !== 'completed') throw new Error();
    expect(out).toMatchObject({ verified: true, repairs: 0 });
    expect(out.text).toMatch(/Verified:\n• Lab 3 is due 2026-12-02 \[E1\]/);
    expect(out.text).toMatch(/Assumptions \(not verified\):/);
    expect(out.text).toMatch(/Suggestions \(my own ideas, not verified data\):/);
    expect(out.text).toMatch(
      /\[E1\] lms_get_assignments · call t1 · retrieved 2026-11-27 12:00 UTC/,
    );
  });

  it('a fabricated grade is never shown: after the allowed repairs the answer is cut down to what is verified', async () => {
    const w = new World({ lms_get_grades: () => ({ grades: [{ course: 'CS101', score: 71 }] }) });
    const lie = submit({
      answer: 'Your grades.',
      facts: [
        { claim: 'CS101 score is 71', evidence: ['E1'] },
        { claim: 'CS101 score is 94', evidence: ['E1'] },
      ],
    });
    const { run } = setup(
      [
        call('lms_get_grades', {}, 't1'),
        lie,
        submit(
          { answer: 'Your grades.', facts: [{ claim: 'CS101 score is 94', evidence: ['E1'] }] },
          'a2',
        ),
        submit(
          { answer: 'Your grades.', facts: [{ claim: 'CS101 score is 94', evidence: ['E1'] }] },
          'a3',
        ),
      ],
      w,
    );
    const out = await run('What are my grades?');
    if (out.status !== 'completed') throw new Error();
    expect(out.verified).toBe(false);
    const verifiedSection = out.text.split('\n\n').find((x) => x.startsWith('Verified:')) ?? '';
    expect(verifiedSection).not.toContain('94'); // never presented as verified
    // the dropped claim is reported without repeating the number nobody could back up
    expect(out.text).toMatch(
      /Could not verify, so not stated: CS101 score is \[unverified figure\]/,
    );
    expect(out.text).not.toMatch(/\b94\b/);
    expect(out.violations.join(' ')).toMatch(/94/);
  });

  it('counts must match the list that was returned', async () => {
    const w = new World({ gmail_list_unread: () => ({ messages: [{ id: 1 }, { id: 2 }] }) });
    const { run } = setup(
      [
        call('gmail_list_unread', {}, 't1'),
        { text: 'You have 7 unread emails.' },
        submit({
          answer: 'Unread emails.',
          facts: [{ claim: 'You have 2 unread emails', evidence: ['E1'] }],
        }),
      ],
      w,
    );
    const out = await run('how many unread emails?');
    if (out.status !== 'completed') throw new Error();
    expect(out.text).toContain('You have 2 unread emails');
    expect(out.violations.join(' ')).toMatch(/7/);
  });

  it('plain conversation needs no tools and is not interrupted', async () => {
    const { run, llm } = setup([{ text: 'Good morning! How can I help?' }], new World());
    const out = await run('hello');
    expect(out).toMatchObject({
      status: 'completed',
      text: 'Good morning! How can I help?',
      verified: true,
      repairs: 0,
    });
    expect(llm.requests).toHaveLength(1);
  });

  it('honest ignorance is accepted: unknown is a valid answer', async () => {
    const w = new World({ lms_get_assignments: () => ({ assignments: [] }) });
    const { run } = setup(
      [
        call('lms_get_assignments', {}, 't1'),
        submit({
          answer: "I couldn't find any assignments.",
          unknown: ['whether anything is due on another course'],
        }),
      ],
      w,
    );
    const out = await run('any assignments?');
    expect(out).toMatchObject({ status: 'completed', verified: true });
  });
});

describe('tool failures are never silent', () => {
  it('the failure is appended by code even when the model says everything worked', async () => {
    const w = new World({ lms_get_assignments: () => new (class extends Error {})('x') });
    // the world throws -> gateway error -> outcome tool_error
    w.callTool = async (r) => {
      w.calls.push(r);
      throw new Error('boom');
    };
    const { run } = setup(
      [call('lms_get_assignments', {}, 't1'), { text: 'All done, nothing is due!' }],
      w,
    );
    const out = await run('assignments?');
    if (out.status !== 'completed') throw new Error();
    expect(out.text).toMatch(/Tool problems[^\n]*\n• lms_get_assignments returned an error \[E1\]/);
  });
});

describe('deterministic validation of tool arguments and outputs', () => {
  it('arguments that break the schema are rejected before anything executes', async () => {
    const w = new World();
    const { run, llm } = setup(
      [
        call('gmail_list_unread', { limit: 9999 }, 't1'),
        call('gmail_list_unread', { limit: 5, bogus: true }, 't2'),
        { text: 'ok' },
      ],
      w,
    );
    await run('unread?');
    expect(w.calls.filter((c) => c.name === 'gmail_list_unread')).toHaveLength(0);
    expect(lastTool(llm, 1)).toMatchObject({ outcome: 'invalid_arguments' });
    expect(JSON.stringify(lastTool(llm, 1).result)).toMatch(/schema/);
  });

  it('a result that does not match the declared output schema is discarded and cannot become evidence', async () => {
    const w = new World({ lms_get_assignments: () => ({ wrong: 'shape', due: '2026-12-31' }) });
    const { run, llm } = setup(
      [
        call('lms_get_assignments', {}, 't1'),
        submit({
          answer: 'Due 2026-12-31.',
          facts: [{ claim: 'Due 2026-12-31', evidence: ['E1'] }],
        }),
        submit({ answer: 'Unknown.', unknown: ['assignments'] }, 'a2'),
      ],
      w,
    );
    const out = await run('what is due?');
    const toolMessage = lastTool(llm, 1);
    expect(toolMessage.outcome).toBe('invalid_output');
    expect(JSON.stringify(toolMessage)).not.toContain('2026-12-31');
    if (out.status !== 'completed') throw new Error();
    expect(out.text).not.toMatch(/Verified:/);
    expect(out.text).toMatch(/returned data that failed validation/);
  });

  it('submit_answer must be well-formed and must be the only call', async () => {
    const w = assignments([{ t: 1 }]);
    const { run, llm } = setup(
      [
        call('submit_answer', { answer: 'x' }, 'bad'),
        {
          toolCalls: [
            { id: 'a', name: 'lms_get_assignments', arguments: {} },
            {
              id: 'b',
              name: 'submit_answer',
              arguments: { answer: 'x', facts: [], assumptions: [], suggestions: [], unknown: [] },
            },
          ],
        },
        submit({ answer: 'One.', facts: [{ claim: '1 assignment', evidence: ['E1'] }] }, 'good'),
      ],
      w,
    );
    const out = await run('assignments?');
    expect(
      JSON.parse((llm.requests[1]!.messages.at(-1) as { content: string }).content),
    ).toMatchObject({ outcome: 'invalid_arguments' });
    expect(out.status).toBe('completed');
    expect(w.calls.filter((c) => c.name === 'lms_get_assignments')).toHaveLength(1); // the real tool still ran
  });
});

describe('arithmetic is delegated to code', () => {
  it('a number from util_calculate is evidence; the same number guessed by the model is not', async () => {
    const w = new World({ util_calculate: () => ({ expression: 'avg(80, 91)', value: 85.5 }) });
    const { run } = setup(
      [
        { text: 'The average is 85.5.' },
        call('util_calculate', { expression: 'avg(80, 91)' }, 't1'),
        submit({
          answer: 'Average computed.',
          facts: [{ claim: 'The average of 80 and 91 is 85.5', evidence: ['E1'] }],
        }),
      ],
      w,
    );
    const out = await run('what is the average of 80 and 91?');
    if (out.status !== 'completed') throw new Error();
    expect(out.repairs).toBe(1); // the unsupported first guess was bounced
    expect(out.text).toContain('85.5 [E1]');
  });

  const calc = () =>
    new World({
      util_calculate: (a) => ({ expression: a.expression, value: 391, answer: '17*23 = 391' }),
    });

  it('response_mode "direct" makes the tool answer the reply, with no further model call', async () => {
    const { run, llm } = setup(
      [call('util_calculate', { expression: '17*23', response_mode: 'direct' }, 't1')],
      calc(),
    );
    const out = await run("what's 17 times 23?");
    expect(out).toMatchObject({ status: 'completed', text: '17*23 = 391', verified: true });
    expect(llm.requests).toHaveLength(1);
  });

  it('"continue", or "direct" next to another call, goes back to the model', async () => {
    for (const toolCalls of [
      [
        {
          id: 't1',
          name: 'util_calculate',
          arguments: { expression: '17*23', response_mode: 'continue' },
        },
      ],
      [
        {
          id: 't1',
          name: 'util_calculate',
          arguments: { expression: '17*23', response_mode: 'direct' },
        },
        { id: 't2', name: 'lms_get_grades', arguments: {} },
      ],
    ]) {
      const { run, llm } = setup([{ toolCalls }, { text: 'It is 391.' }], calc());
      const out = await run("what's 17 times 23, and how are my grades?");
      expect(out.status).toBe('completed');
      expect(llm.requests).toHaveLength(2);
    }
  });
});

describe('external actions are verified before success is reported', () => {
  const grant = (recipient = 'a@b.com') =>
    issueGrant(SECRET, {
      tool: 'demo_send_note',
      account: 'default',
      args: { recipient, text: 'hi' },
      ttlMs: 60_000,
    });
  const send = call('demo_send_note', { recipient: 'a@b.com', text: 'hi' }, 's1');
  const w = (says: unknown) => {
    const x = new World({ demo_send_note: () => ({ queued: true, position: 1 }) });
    x.verifierSays = says;
    return x;
  };

  it('verified: the verifier is called with arguments from the call and success may be reported', async () => {
    const world = w({ verified: true });
    const { run } = setup([send, { text: 'I sent the note to a@b.com.' }], world, {
      grants: [grant()],
    });
    const out = await run('send hi to a@b.com');
    const v = world.calls.find((c) => c.name === 'demo_verify_note');
    expect(v?.args).toEqual({ position: 1, recipient: 'a@b.com', text: 'hi' });
    if (out.status !== 'completed') throw new Error();
    expect(out).toMatchObject({ verified: true, repairs: 0 });
    expect(out.text).toMatch(/demo_send_note: executed and independently verified \[E1\]/);
  });

  it('verification failed: success may not be claimed, and the failure is shown', async () => {
    const { run } = setup(
      [
        send,
        { text: 'I sent the note to a@b.com.' },
        {
          text: 'The note was executed, but verification failed so I cannot confirm it was delivered.',
        },
      ],
      w({ verified: false }),
      { grants: [grant()] },
    );
    const out = await run('send hi to a@b.com');
    if (out.status !== 'completed') throw new Error();
    expect(out.repairs).toBe(1);
    expect(out.text).toMatch(/executed but verification FAILED/);
  });

  it('verifier unavailable: executed is reported as "not independently verified", never as confirmed', async () => {
    const noVerifier = new World(
      { demo_send_note: () => ({ queued: true, position: 1 }) },
      TOOLS.filter((t) => t.name !== 'demo_verify_note'),
    );
    const { run } = setup(
      [
        send,
        { text: 'I sent the note.' },
        { text: 'The note was sent, but I could not verify it independently.' },
      ],
      noVerifier,
      { grants: [grant()] },
    );
    const out = await run('send hi to a@b.com');
    if (out.status !== 'completed') throw new Error();
    expect(out.repairs).toBe(1);
    expect(out.text).toMatch(/executed, not independently verified/);
  });

  it('pending approval: the model may not claim the action happened', async () => {
    const world = w({ verified: true });
    const { run } = setup([send], world);
    const out = await run('send hi to a@b.com');
    expect(out.status).toBe('waiting_approval');
    expect(world.calls).toHaveLength(0);
  });

  it('claiming completion with nothing executed is rejected', async () => {
    const { run } = setup(
      [{ text: 'I sent the note to a@b.com.' }, { text: 'I have not sent anything yet.' }],
      new World(),
    );
    const out = await run('send hi to a@b.com');
    if (out.status !== 'completed') throw new Error();
    expect(out.repairs).toBe(1);
    expect(out.text).toBe('I have not sent anything yet.');
  });
});

describe('model escalation: 20B -> 120B', () => {
  const profiles = (llm: ScriptedProvider) => llm.requests.map((r) => r.profile);

  it('simple requests stay on the fast model', async () => {
    const { run, llm } = setup([{ text: 'hello' }], new World());
    await run('hi there');
    expect(profiles(llm)).toEqual(['fast']);
  });

  it('complex requests start on the reasoning model, and say why', async () => {
    const { run, llm, events } = setup([{ text: 'On it.' }], new World());
    const out = await run(
      'Check my email and my assignments, then plan my week around the deadlines',
    );
    expect(profiles(llm)).toEqual(['reasoning']);
    expect(out.profile).toBe('reasoning');
    expect(events.find((e) => e.type === 'model.escalated')).toMatchObject({
      from: 'fast',
      to: 'reasoning',
      reason: expect.stringMatching(/complex request/),
    });
  });

  it('repeated invalid tool calls escalate mid-run, and the stronger model is then used', async () => {
    const { run, llm, events } = setup(
      [
        call('gmail_list_unread', { limit: 0 }, 'a'),
        call('gmail_list_unread', { limit: 0 }, 'b'),
        { text: 'hello' },
      ],
      new World(),
    );
    await run('hi');
    expect(profiles(llm)).toEqual(['fast', 'fast', 'reasoning']);
    expect(events.find((e) => e.type === 'model.escalated')).toMatchObject({
      reason: expect.stringMatching(/invalid/),
    });
  });

  it('a rejected answer escalates before the repair attempt', async () => {
    const { run, llm } = setup(
      [{ text: 'You have 3 unread emails.' }, { text: 'I cannot check your email right now.' }],
      new World(),
    );
    await run('hi');
    expect(profiles(llm)).toEqual(['fast', 'reasoning']);
  });

  it('escalation can be switched off, and an explicit reasoning profile is never demoted', async () => {
    const off = setup([{ text: 'hello' }], new World(), { reliability: { escalation: false } });
    await off.run('Check my email and my assignments, then plan my week around the deadlines');
    expect(profiles(off.llm)).toEqual(['fast']);
    const r = setup([{ text: 'hello' }], new World(), { profile: 'reasoning' });
    await r.run('hi');
    expect(profiles(r.llm)).toEqual(['reasoning']);
  });
});

describe('state survives a pause for approval', () => {
  it('evidence gathered before the pause can still be cited after resuming', async () => {
    const w = new World({
      lms_get_assignments: () => ({ assignments: [{ title: 'Lab 3' }] }),
      demo_send_note: () => ({ queued: true, position: 1 }),
    });
    const first = setup(
      [
        {
          toolCalls: [
            { id: 't1', name: 'lms_get_assignments', arguments: {} },
            { id: 's1', name: 'demo_send_note', arguments: { recipient: 'a@b.com', text: 'hi' } },
          ],
        },
      ],
      w,
    );
    const paused = await first.run('check assignments then send a note');
    expect(paused.status).toBe('waiting_approval');
    const g = issueGrant(SECRET, {
      tool: 'demo_send_note',
      account: 'default',
      args: { recipient: 'a@b.com', text: 'hi' },
      ttlMs: 60_000,
    });
    const second = setup(
      [
        submit({
          answer: 'Done.',
          facts: [{ claim: '1 assignment: Lab 3', evidence: ['E1'] }],
          unknown: ['delivery confirmation'],
        }),
      ],
      w,
      { grants: [g] },
    );
    const out = await second.run('', {
      userMessage: undefined,
      priorMessages: paused.messages,
      grants: [g],
    });
    expect(out.status).toBe('completed');
    if (out.status === 'completed') expect(out.text).toContain('Lab 3 [E1]');
  });
});

describe('stale data is labelled by code', () => {
  it('evidence flagged stale is marked in the rendered answer', async () => {
    // the tool declares that `freshness` may accompany its data
    const tools = TOOLS.map((t) =>
      t.name === 'lms_get_assignments'
        ? {
            ...t,
            outputSchema: {
              type: 'object',
              required: ['assignments'],
              properties: { assignments: { type: 'array' }, freshness: { type: 'object' } },
            },
          }
        : t,
    );
    const w = new World(
      {
        lms_get_assignments: () => ({
          assignments: [{ title: 'Lab 3' }],
          freshness: { stale: true, lastSyncedAt: '2026-11-20T00:00:00Z' },
        }),
      },
      tools,
    );
    const { run } = setup(
      [
        call('lms_get_assignments', {}, 't1'),
        submit({ answer: 'Lab 3.', facts: [{ claim: 'Lab 3 is listed', evidence: ['E1'] }] }),
      ],
      w,
    );
    const out = await run('assignments?');
    if (out.status !== 'completed') throw new Error(out.status);
    expect(out.text).toMatch(/Lab 3 is listed \[E1\] \(source data may be out of date\)/);
    expect(out.text).toMatch(/SOURCE DATA MAY BE OUT OF DATE/);
  });
});

describe('reliability can be disabled for A/B evaluation only', () => {
  it('with reliability off the old behaviour is preserved (no submit_answer offered)', async () => {
    const { run, llm } = setup([{ text: 'You have 9 emails.' }], new World(), {
      reliability: { enabled: false },
    });
    const out = await run('emails?');
    expect(out).toMatchObject({ status: 'completed', text: 'You have 9 emails.' });
    expect(llm.requests[0]!.tools!.map((t) => t.name)).not.toContain('submit_answer');
  });
});

describe('natural-reply mode is coherent end to end', () => {
  it('its system prompt never tells the model to call a tool that is not offered', async () => {
    const natural = defaultSystemPrompt('Asia/Karachi', NOW, undefined, { answerMode: 'natural' });
    expect(natural).not.toMatch(/submit_answer/);
    expect(natural).not.toMatch(/evidence id/i);
    expect(defaultSystemPrompt('Asia/Karachi', NOW)).toMatch(/submit_answer/);
    // and the default prompt the loop builds for itself follows the mode too
    const { run, llm } = setup([{ text: 'hey!' }], new World({}), {
      reliability: { answerMode: 'natural' },
    });
    await run('hi', { systemPrompt: undefined });
    expect(llm.requests[0]!.tools!.map((t) => t.name)).not.toContain('submit_answer');
    expect(JSON.stringify(llm.requests[0]!.messages[0])).not.toMatch(/submit_answer/);
  });

  it('recovers when the model service rejects a response (e.g. a tool call that does not exist), within a bound', async () => {
    const rejected = () => ({
      error: new LlmError(
        'provider rejected request (400): tool call validation failed',
        'bad_request',
        { status: 400, retryable: false },
      ),
    });
    const ok = setup([rejected(), { text: 'here you go' }], new World({}), {
      reliability: { answerMode: 'natural' },
    });
    const r1 = await ok.run('hi');
    expect(r1.status).toBe('completed');
    expect(JSON.stringify(ok.llm.requests[1]!.messages.at(-1))).toMatch(
      /rejected your last response/,
    );
    expect(ok.events.some((e) => e.type === 'llm.failed' && /recovered/.test(e.message))).toBe(
      true,
    );

    const bad = setup([rejected(), rejected(), rejected()], new World({}), {
      reliability: { answerMode: 'natural' },
    });
    const r2 = await bad.run('hi');
    expect(r2).toMatchObject({ status: 'failed', reason: 'llm_bad_request' });
    expect(bad.events.filter((e) => e.type === 'llm.failed')).toHaveLength(3);
  });
});
