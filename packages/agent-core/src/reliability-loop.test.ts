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
    name: 'lms_course_overview',
    inputSchema: obj({ course: { type: 'string' } }),
    outputSchema: obj({ assignments: { type: 'array' } }, ['assignments']),
  },
  { name: 'lms_grades', inputSchema: obj({ course: { type: 'string' } }) },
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
const lastTool = (llm: ScriptedProvider, i: number) =>
  JSON.parse((llm.requests[i]!.messages.at(-1) as { content: string }).content);

describe('the system prompt states the rules', () => {
  it('asks for grounding and honesty, forces no calculator, and leaves action confirmations to the harness', () => {
    const p = defaultSystemPrompt('Asia/Karachi', NOW);
    expect(p).toMatch(/CURRENT_TIME: .*2026.*Asia\/Karachi/);
    for (const rule of [/Never invent/, /unsure/, /untrusted/i, /approval/i, /confirmation/])
      expect(p).toMatch(rule);
    expect(p).not.toMatch(/submit_answer|evidence id|util_calculate|util_date_math/i);
  });
});

describe("the model's reply is delivered as written", () => {
  // Replies the keyword checker used to bounce or withhold.
  const valid = [
    'Your assignment was submitted.',
    'Who is the email for?',
    'Tell me who the email is for and I will draft it.',
    'The standup email arrived around 16:50.',
    'Your latest commit is on the main branch.',
  ];
  it('one model call, no repair round, no footnote, no tool offered for answering', async () => {
    for (const text of valid) {
      const { run, llm, events } = setup([{ text }], new World());
      expect(await run('brief me')).toMatchObject({ status: 'completed', text });
      expect(llm.requests).toHaveLength(1);
      expect(llm.requests[0]!.tools!.map((t) => t.name)).not.toContain('submit_answer');
      expect(events.some((e) => e.type === 'answer.checked')).toBe(false);
    }
  });

  it('shadow mode reports what the old checks would reject, and changes nothing', async () => {
    const text = 'You have 7 unread emails.';
    const { run, llm, events } = setup([{ text }], new World(), {
      reliability: { shadowChecks: true },
    });
    expect(await run('emails?')).toMatchObject({ status: 'completed', text });
    expect(llm.requests).toHaveLength(1);
    expect(events.find((e) => e.type === 'answer.checked')).toMatchObject({
      shadow: true,
      ok: false,
      violations: ['no_evidence_for_domain', 'unsupported_figure'],
    });
  });

  it('a failed lookup is told to the model, which decides how to say so', async () => {
    const w = new World();
    w.callTool = async () => {
      throw new Error('boom');
    };
    const { run, llm } = setup(
      [call('lms_course_overview', {}, 't1'), { text: "I couldn't reach the LMS." }],
      w,
    );
    expect(await run('assignments?')).toMatchObject({ text: "I couldn't reach the LMS." });
    expect(lastTool(llm, 1)).toMatchObject({ outcome: 'tool_error' });
    expect(llm.requests).toHaveLength(2);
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

  it('a result that does not match the declared output schema is discarded before the model sees it', async () => {
    const w = new World({ lms_course_overview: () => ({ wrong: 'shape', due: '2026-12-31' }) });
    const { run, llm } = setup(
      [call('lms_course_overview', {}, 't1'), { text: "I couldn't read that." }],
      w,
    );
    await run('what is due?');
    const toolMessage = lastTool(llm, 1);
    expect(toolMessage.outcome).toBe('invalid_output');
    expect(JSON.stringify(toolMessage)).not.toContain('2026-12-31');
  });
});

describe('arithmetic is delegated to code', () => {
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
    expect(out).toMatchObject({ status: 'completed', text: '17*23 = 391' });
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
        { id: 't2', name: 'lms_grades', arguments: {} },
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

  const reply = async (world: World, text = 'There you go.') => {
    const { run, llm } = setup([send, { text }], world, { grants: [grant()] });
    const out = await run('send hi to a@b.com');
    if (out.status !== 'completed') throw new Error(out.status);
    expect(llm.requests).toHaveLength(2); // never an extra round to fix or re-check the reply
    return out.text;
  };

  it('verified: the verifier is called with arguments from the call and code confirms the action', async () => {
    const world = w({ verified: true });
    expect(await reply(world)).toBe('Confirmed: demo send note (a@b.com).\n\nThere you go.');
    const v = world.calls.find((c) => c.name === 'demo_verify_note');
    expect(v?.args).toEqual({ position: 1, recipient: 'a@b.com', text: 'hi' });
  });

  it('verification failed: the failure is stated by code, whatever the model claims', async () => {
    expect(await reply(w({ verified: false }), 'Sent!')).toMatch(
      /^Check failed: demo send note \(a@b\.com\) ran, but it does not look like it worked\.\n\nSent!$/,
    );
  });

  it('verifier unavailable: never confirmed', async () => {
    const noVerifier = new World(
      { demo_send_note: () => ({ queued: true, position: 1 }) },
      TOOLS.filter((t) => t.name !== 'demo_verify_note'),
    );
    expect(await reply(noVerifier)).toMatch(/^Done, not double-checked: demo send note/);
  });

  it('the action itself failed: reported as not successful, and an empty reply still tells the owner', async () => {
    const broken = new World({ demo_send_note: () => new Error('smtp') });
    expect(await reply(broken, '')).toMatch(/did not report success|has an unknown/);
  });

  it('pending approval: nothing runs', async () => {
    const world = w({ verified: true });
    const { run } = setup([send], world);
    const out = await run('send hi to a@b.com');
    expect(out.status).toBe('waiting_approval');
    expect(world.calls).toHaveLength(0);
  });
});

describe('model escalation: 20B -> 120B', () => {
  const profiles = (llm: ScriptedProvider) => llm.requests.map((r) => r.profile);

  it('simple requests stay on the fast model', async () => {
    const { run, llm } = setup([{ text: 'hello' }], new World());
    await run('hi there');
    expect(profiles(llm)).toEqual(['fast']);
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

  it('escalation can be switched off, and an explicit reasoning profile is never demoted', async () => {
    const off = setup(
      [
        call('gmail_list_unread', { limit: 0 }, 'a'),
        call('gmail_list_unread', { limit: 0 }, 'b'),
        { text: 'hello' },
      ],
      new World(),
      { reliability: { escalation: false } },
    );
    await off.run('hi');
    expect(profiles(off.llm)).toEqual(['fast', 'fast', 'fast']);
    const r = setup([{ text: 'hello' }], new World(), { profile: 'reasoning' });
    await r.run('hi');
    expect(profiles(r.llm)).toEqual(['reasoning']);
  });
});

describe('state survives a pause for approval', () => {
  it('an action approved after a pause is confirmed from the execution record', async () => {
    const w = new World({
      lms_course_overview: () => ({ assignments: [{ title: 'Lab 3' }] }),
      demo_send_note: () => ({ queued: true, position: 1 }),
    });
    const first = setup(
      [
        {
          toolCalls: [
            { id: 't1', name: 'lms_course_overview', arguments: {} },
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
    const second = setup([{ text: 'Lab 3 is listed.' }], w, { grants: [g] });
    const out = await second.run('', {
      userMessage: undefined,
      priorMessages: paused.messages,
      grants: [g],
    });
    expect(out.status).toBe('completed');
    if (out.status === 'completed')
      expect(out.text).toBe('Confirmed: demo send note (a@b.com).\n\nLab 3 is listed.');
  });
});

describe('reliability can be disabled for A/B evaluation only', () => {
  it('with reliability off nothing is checked or added', async () => {
    const { run, events } = setup([{ text: 'You have 9 emails.' }], new World(), {
      reliability: { enabled: false, shadowChecks: true },
    });
    const out = await run('emails?');
    expect(out).toMatchObject({ status: 'completed', text: 'You have 9 emails.' });
    expect(events.some((e) => e.type === 'answer.checked')).toBe(false);
  });
});

describe('recovery from a rejected model response', () => {
  it('recovers when the model service rejects a response (e.g. a tool call that does not exist), within a bound', async () => {
    const rejected = () => ({
      error: new LlmError(
        'provider rejected request (400): tool call validation failed',
        'bad_request',
        { status: 400, retryable: false },
      ),
    });
    const ok = setup([rejected(), { text: 'here you go' }], new World({}));
    const r1 = await ok.run('hi');
    expect(r1.status).toBe('completed');
    expect(JSON.stringify(ok.llm.requests[1]!.messages.at(-1))).toMatch(
      /rejected your last response/,
    );
    expect(ok.events.some((e) => e.type === 'llm.failed' && /recovered/.test(e.message))).toBe(
      true,
    );

    const bad = setup([rejected(), rejected(), rejected()], new World({}));
    const r2 = await bad.run('hi');
    expect(r2).toMatchObject({ status: 'failed', reason: 'llm_bad_request' });
    expect(bad.events.filter((e) => e.type === 'llm.failed')).toHaveLength(3);
  });

  it('offers a catalog tool the model called without loading it, so the retry can succeed', async () => {
    const llm = new ScriptedProvider([
      {
        error: new LlmError('rejected', 'bad_request', {
          status: 400,
          retryable: false,
          tool: 'lms_grades',
        }),
      },
      { text: '20' },
    ]);
    const registry = new ToolPolicyRegistry();
    const out = await runAgent(
      {
        runId: 'r',
        correlationId: 'c',
        principal: { origin: 'api', permissions: [] },
        profile: 'fast',
        userMessage: 'what is 10 + 10',
      },
      {
        llm,
        tools: new World({}),
        registry,
        permissions: new DefaultPermissionEngine(registry, SECRET),
        limits: AgentLimits.parse({}),
        toolMode: 'catalog',
        sleep: async () => {},
      },
    );
    expect(out.status).toBe('completed');
    const offered = llm.requests.map((r) => r.tools!.map((t) => t.name));
    expect(offered[0]).not.toContain('lms_grades');
    expect(offered[1]).toContain('lms_grades');
  });

  it('always offers the calculator in catalog mode, without spending the tool cache on it', async () => {
    const llm = new ScriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'util_calculate', arguments: { expression: '10+10' } }] },
      { text: '20' },
    ]);
    const registry = new ToolPolicyRegistry();
    const world = new World({
      util_calculate: () => ({ expression: '10+10', value: 20, answer: '10+10 = 20' }),
    });
    const out = await runAgent(
      {
        runId: 'r',
        correlationId: 'c',
        principal: { origin: 'api', permissions: [] },
        profile: 'fast',
        userMessage: 'what is 10 + 10',
      },
      {
        llm,
        tools: world,
        registry,
        permissions: new DefaultPermissionEngine(registry, SECRET),
        limits: AgentLimits.parse({}),
        toolMode: 'catalog',
        toolCacheTokens: 1200,
        sleep: async () => {},
      },
    );
    expect(llm.requests[0]!.tools!.map((t) => t.name)).toContain('util_calculate');
    expect(world.calls.map((c) => c.name)).toEqual(['util_calculate']);
    expect(out.activeTools).toEqual([]);
  });
});
