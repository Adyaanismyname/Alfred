import { describe, expect, it } from 'vitest';
import type { LlmMessage } from '@alfred/llm-provider';
import { renderAnswer, SUBMIT_ANSWER_TOOL, type StructuredAnswer } from './answer.js';
import { EvidenceLedger, isStale } from './evidence.js';
import {
  checkPlain,
  checkStructured,
  domainsIn,
  numbersIn,
  unsupportedFigures,
} from './grounding.js';
import { assessComplexity, escalationReason } from './routing.js';
import { SchemaValidator } from './schema.js';

const ev = (
  l: EvidenceLedger,
  tool: string,
  data: unknown,
  o: {
    ok?: boolean;
    sideEffect?: boolean;
    verified?: 'verified' | 'failed' | 'unavailable' | 'not_required';
    stale?: boolean;
    failure?: string;
    write?: boolean;
  } = {},
) =>
  l.add({
    tool,
    toolCallId: 'call-' + tool,
    retrievedAt: '2026-11-27T12:00:00.000Z',
    ok: o.ok ?? true,
    failure: o.failure,
    sideEffect: o.sideEffect ?? false,
    ...(o.write === undefined ? {} : { write: o.write }),
    verification: { status: o.verified ?? 'not_required' },
    stale: o.stale ?? false,
    data,
  });
const ctx = (l: EvidenceLedger, contextText = 'Friday 27 November 2026, 17:00') => ({
  ledger: l,
  contextText,
});
const ans = (over: Partial<StructuredAnswer>): StructuredAnswer => ({
  answer: 'Here is what I found.',
  facts: [],
  assumptions: [],
  suggestions: [],
  unknown: [],
  ...over,
});

describe('SchemaValidator', () => {
  const v = new SchemaValidator();
  const schema = {
    type: 'object',
    required: ['q'],
    additionalProperties: false,
    properties: {
      q: { type: 'string' },
      n: { type: 'integer', minimum: 1 },
      k: { enum: ['a', 'b'] },
    },
  };
  it('accepts valid data and names the problems of invalid data without echoing values', () => {
    expect(v.validate(schema, { q: 'x', n: 2 })).toEqual([]);
    const errs = v.validate(schema, { n: 0, k: 'SECRET-VALUE', extra: 1 });
    expect(errs.join(' | ')).toMatch(/required|q/);
    expect(errs.join(' | ')).toMatch(/minimum|>=/);
    expect(errs.join(' | ')).toContain('"extra"');
    expect(errs.join('')).not.toContain('SECRET-VALUE');
  });
  it('treats a missing schema as "nothing to check"', () =>
    expect(v.validate(undefined, 123)).toEqual([]));
  it('the submit_answer schema rejects malformed answers deterministically', () => {
    const p = SUBMIT_ANSWER_TOOL.parameters;
    expect(v.validate(p, ans({}))).toEqual([]);
    expect(
      v.validate(p, { ...ans({}), facts: [{ claim: 'x', evidence: [] }] }).length,
    ).toBeGreaterThan(0); // fact needs evidence
    expect(
      v.validate(p, { ...ans({}), facts: [{ claim: 'x', evidence: ['not-an-id'] }] }).length,
    ).toBeGreaterThan(0);
    expect(v.validate(p, { answer: 'x' }).length).toBeGreaterThan(0);
  });
});

describe('figures: hallucinated numbers are found, grounded ones are not', () => {
  it('extracts numbers robustly', () => {
    expect(numbersIn('Due 2026-12-01 at 09:30, worth 15%, total 1,200 [E2]\n1. first')).toEqual([
      2026, 12, 1, 9, 30, 15, 1200,
    ]);
  });
  it('a number present in cited evidence is supported; an invented one is not', () => {
    const l = new EvidenceLedger();
    const e = ev(l, 'lms_get_grades', { grades: [{ course: 'CS101', score: 88.5, max: 100 }] });
    expect(unsupportedFigures('CS101 score is 88.5 out of 100', ctx(l), [e.id])).toEqual([]);
    expect(unsupportedFigures('CS101 score is 92', ctx(l), [e.id])).toEqual([92]);
  });
  it('counts are supported by the length of the returned list', () => {
    const l = new EvidenceLedger();
    ev(l, 'gmail_list_unread', { messages: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    expect(unsupportedFigures('You have 3 unread emails', ctx(l))).toEqual([]);
    expect(unsupportedFigures('You have 5 unread emails', ctx(l))).toEqual([5]);
  });
  it('natural rounding and am/pm readings are not inventions; different values still are', () => {
    const l = new EvidenceLedger();
    ev(l, 'util_calculate', { value: 83.6666666667 });
    ev(l, 'calendar_get_today', { events: [{ startLocal: 'Friday 27 November 2026 at 18:30' }] });
    expect(unsupportedFigures('average 83.67, about 83.7, roughly 84', ctx(l))).toEqual([]);
    expect(unsupportedFigures('average 85', ctx(l))).toEqual([85]);
    expect(unsupportedFigures('the event is at 6:30 pm', ctx(l))).toEqual([]);
    expect(unsupportedFigures('the event is at 7:30 pm', ctx(l))).toEqual([7]);
    // a bare 6 is NOT excused just because some time in the evidence is 18:30
    expect(unsupportedFigures('you have 6 unread emails', ctx(l))).toEqual([6]);
  });
  it('failed calls support nothing', () => {
    const l = new EvidenceLedger();
    ev(l, 'lms_get_grades', { score: 77 }, { ok: false, failure: 'timeout' });
    expect(unsupportedFigures('score is 77', ctx(l))).toEqual([77]);
  });
  it('numbers from the user message and the current time are not inventions', () => {
    expect(
      unsupportedFigures('Done: 45 minutes from 17:00', {
        ledger: new EvidenceLedger(),
        contextText: 'remind me in 45 minutes. now: 17:00',
      }),
    ).toEqual([]);
  });
});

describe('structured answers', () => {
  it('a fully grounded answer passes', () => {
    const l = new EvidenceLedger();
    const e = ev(l, 'lms_get_assignments', {
      assignments: [{ title: 'Lab 3', due: '2026-12-02T10:00:00Z' }],
    });
    const a = ans({
      answer: 'You have 1 assignment due soon.',
      facts: [{ claim: 'Lab 3 is due 2026-12-02 at 10:00', evidence: [e.id] }],
    });
    expect(checkStructured(a, ctx(l))).toEqual([]);
  });
  it('rejects citations that do not exist, that failed, or that are from the wrong area', () => {
    const l = new EvidenceLedger();
    const bad = ev(l, 'lms_get_assignments', {}, { ok: false, failure: 'timeout' });
    const mail = ev(l, 'gmail_list_unread', { messages: [] });
    const codes = checkStructured(
      ans({
        answer: 'ok',
        facts: [
          { claim: 'Lab 3 is an assignment', evidence: ['E99'] },
          { claim: 'The assignment is due', evidence: [bad.id] },
          { claim: 'The assignment is due Friday', evidence: [mail.id] },
        ],
      }),
      ctx(l),
    ).map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(['unknown_citation', 'failed_evidence_cited']));
  });
  it('an invented name, address or course code is caught even when the claim has no numbers', () => {
    const l = new EvidenceLedger();
    const e = ev(l, 'gmail_search_messages', {
      messages: [{ from: 'Dr Khan <khan@nust.edu.pk>', subject: 'Thesis draft' }],
    });
    const check = (claim: string) =>
      checkStructured(ans({ answer: 'Found.', facts: [{ claim, evidence: [e.id] }] }), ctx(l)).map(
        (v) => v.code,
      );
    expect(check('Dr Khan wrote about the thesis draft')).toEqual([]);
    expect(check('Professor Haider wrote about the thesis draft')).toContain('unsupported_entity');
    expect(check('Dr Khan wrote from khan@evil.test')).toContain('unsupported_entity');
    expect(check('Dr Khan wrote about CS999')).toContain('unsupported_entity');
    // names the user supplied themselves are not inventions
    const l2 = new EvidenceLedger();
    const e2 = ev(l2, 'calendar_list_events', { events: [{ title: 'Call' }] });
    expect(
      checkStructured(
        ans({ answer: 'ok', facts: [{ claim: 'The call with Ali is listed', evidence: [e2.id] }] }),
        ctx(l2, 'schedule a call with Ali'),
      ).map((v) => v.code),
    ).toEqual([]);
  });
  it('information crosses systems: an email may legitimately support a statement about a quiz', () => {
    const l = new EvidenceLedger();
    const mail = ev(l, 'gmail_list_unread', {
      messages: [{ subject: 'Quiz 2 rescheduled to 2026-12-03' }],
    });
    expect(
      checkStructured(
        ans({
          answer: 'One email.',
          facts: [{ claim: 'An email says Quiz 2 moved to 2026-12-03', evidence: [mail.id] }],
        }),
        ctx(l),
      ),
    ).toEqual([]);
    // ...but a quiz claim with no email/lms/calendar evidence at all is still rejected
    expect(
      checkPlain('Your quiz is on Thursday.', ctx(new EvidenceLedger())).map((v) => v.code),
    ).toContain('no_evidence_for_domain');
    // coding data is not related to those: a "diff" claim needs a coding tool
    expect(checkPlain('The diff touches three files.', ctx(l)).map((v) => v.code)).toContain(
      'no_evidence_for_domain',
    );
  });
  it('"calendar days" is arithmetic wording, not a claim about the calendar', () => {
    expect(checkPlain('That date is five calendar days away.', ctx(new EvidenceLedger()))).toEqual(
      [],
    );
    expect(
      checkPlain('You have a meeting tomorrow.', ctx(new EvidenceLedger())).map((v) => v.code),
    ).toContain('no_evidence_for_domain');
  });
  it('rejects a fact whose figure is not in its own cited evidence even if another call has it', () => {
    const l = new EvidenceLedger();
    const a = ev(l, 'lms_get_grades', { score: 70 });
    ev(l, 'lms_get_assignments', { points: 95 });
    expect(
      checkStructured(
        ans({ answer: 'Grade info.', facts: [{ claim: 'Your grade is 95', evidence: [a.id] }] }),
        ctx(l),
      ).map((v) => v.code),
    ).toContain('unsupported_figure');
  });
  it('a headline that talks about the user\'s data with no evidence is rejected, an honest "unknown" is not', () => {
    const l = new EvidenceLedger();
    expect(
      checkStructured(ans({ answer: 'Your assignment is due tomorrow.' }), ctx(l)).map(
        (v) => v.code,
      ),
    ).toContain('no_evidence_for_domain');
    expect(
      checkStructured(
        ans({
          answer: "I couldn't check your assignments because the LMS is unavailable.",
          unknown: ['assignment deadlines'],
        }),
        ctx(l),
      ),
    ).toEqual([]);
  });
});

describe('plain-text answers', () => {
  it('chit-chat passes; unsupported data claims do not', () => {
    const l = new EvidenceLedger();
    expect(checkPlain('Hello! How can I help you today?', ctx(l))).toEqual([]);
    expect(
      checkPlain('You have 4 unread emails from your supervisor.', ctx(l)).map((v) => v.code),
    ).toEqual(expect.arrayContaining(['no_evidence_for_domain', 'unsupported_figure']));
  });
  it('arithmetic done by the model is flagged; the same result from a tool is not', () => {
    const l = new EvidenceLedger();
    expect(unsupportedFigures('The average is 88.5', ctx(l))).toEqual([88.5]);
    ev(l, 'util_calculate', { expression: 'avg(85, 92)', value: 88.5 });
    expect(unsupportedFigures('The average is 88.5', ctx(l))).toEqual([]);
  });
});

describe('claims of completed actions', () => {
  it('"I sent it" with nothing executed is a violation; with a verified action it is fine', () => {
    const l = new EvidenceLedger();
    expect(checkPlain('I sent the note to Dr Khan.', ctx(l)).map((v) => v.code)).toContain(
      'unverified_action_claim',
    );
    ev(l, 'demo_send_note', { queued: true }, { sideEffect: true, verified: 'verified' });
    expect(checkPlain('I sent the note to Dr Khan.', ctx(l))).toEqual([]);
  });
  it('saying a draft was made needs a draft to have been made', () => {
    const l = new EvidenceLedger();
    for (const claim of [
      "I've drafted that for you.",
      'I\u2019ve drafted that for you.',
      'The message has been drafted.',
    ])
      expect(
        checkPlain(claim, ctx(l)).map((v) => v.code),
        claim,
      ).toContain('unverified_action_claim');
    ev(l, 'gmail_create_draft', { draftId: 'r1' }, { write: true });
    expect(checkPlain("I've drafted that for you.", ctx(l))).toEqual([]);
  });
  it('executed-but-unverified must be worded as such', () => {
    const l = new EvidenceLedger();
    ev(l, 'demo_send_note', { queued: true }, { sideEffect: true, verified: 'unavailable' });
    expect(checkPlain('I sent the note.', ctx(l)).map((v) => v.code)).toContain(
      'unverified_action_claim',
    );
    expect(
      checkPlain('The note was sent, but I could not verify it independently.', ctx(l)),
    ).toEqual([]);
  });
  it('questions, intentions and pending approvals are not claims', () => {
    const l = new EvidenceLedger();
    expect(checkPlain('I can send the note once you approve it.', ctx(l))).toEqual([]);
    expect(checkPlain('Shall I send it?', ctx(l))).toEqual([]);
  });
});

describe('rendering', () => {
  it('separates verified facts, assumptions, suggestions and unknowns, and cites sources with timestamps', () => {
    const l = new EvidenceLedger();
    const e = ev(l, 'lms_get_assignments', { assignments: [1] }, { stale: true });
    const out = renderAnswer(
      ans({
        answer: 'One assignment.',
        facts: [{ claim: 'Lab 3 is due soon', evidence: [e.id] }],
        assumptions: ['You mean CS101'],
        suggestions: ['Start tonight'],
        unknown: ['Its weighting'],
      }),
      l,
    );
    expect(out).toMatch(/Verified:\n• Lab 3 is due soon \[E1\] \(source data may be out of date\)/);
    expect(out).toMatch(/Assumptions \(not verified\):\n• You mean CS101/);
    expect(out).toMatch(/Suggestions \(my own ideas, not verified data\):\n• Start tonight/);
    expect(out).toMatch(/Unknown \/ could not verify:\n• Its weighting/);
    expect(out).toMatch(
      /\[E1\] lms_get_assignments · call [^ ]+ · retrieved 2026-11-27 12:00 UTC · SOURCE DATA MAY BE OUT OF DATE/,
    );
  });
  it('failures and unverified actions are appended by code, whatever the model wrote', () => {
    const l = new EvidenceLedger();
    ev(l, 'gmail_search_messages', {}, { ok: false, failure: 'timeout' });
    ev(l, 'demo_send_note', { ok: 1 }, { sideEffect: true, verified: 'unavailable' });
    const out = renderAnswer(ans({ answer: 'All done, everything worked!' }), l);
    expect(out).toMatch(/Tool problems[^\n]*\n• gmail_search_messages timed out \[E1\]/);
    expect(out).toMatch(/demo_send_note: executed, not independently verified \[E2\]/);
  });
});

describe('evidence ledger', () => {
  it('rebuilds from persisted tool messages so a resumed run keeps what it verified', () => {
    const env = (o: object) => JSON.stringify({ source: 'tool', untrusted: true, ...o });
    const msgs: LlmMessage[] = [
      {
        role: 'tool',
        toolCallId: 'c1',
        content: env({
          tool: 'lms_get_grades',
          outcome: 'ok',
          evidence: 'E1',
          retrievedAt: '2026-11-27T10:00:00.000Z',
          result: { score: 71 },
        }),
      },
      {
        role: 'tool',
        toolCallId: 'c2',
        content: env({
          tool: 'gmail_search_messages',
          outcome: 'timeout',
          evidence: 'E2',
          retrievedAt: '2026-11-27T10:00:01.000Z',
          result: { error: 'tool timed out' },
        }),
      },
      { role: 'tool', toolCallId: 'c3', content: 'not json' },
      { role: 'tool', toolCallId: 'c4', content: env({ tool: 'x', outcome: 'ok', result: {} }) }, // no evidence id: ignored
    ];
    const l = EvidenceLedger.rebuild(msgs);
    expect(l.all.map((e) => [e.id, e.ok])).toEqual([
      ['E1', true],
      ['E2', false],
    ]);
    expect(l.nextId()).toBe('E3');
    expect(unsupportedFigures('score 71', ctx(l))).toEqual([]);
  });
  it('detects staleness markers', () => {
    expect(isStale({ stale: true })).toBe(true);
    expect(isStale({ freshness: { stale: true } })).toBe(true);
    expect(isStale({ freshness: { stale: false } })).toBe(false);
  });
});

describe('routing and escalation', () => {
  it('simple requests stay on the cheap model; multi-area or planning requests start on the strong one', () => {
    expect(assessComplexity('What time is it?').complex).toBe(false);
    expect(assessComplexity('Do I have any unread emails?').complex).toBe(false);
    expect(
      assessComplexity('Check my email and my assignments and tell me what to focus on').complex,
    ).toBe(true);
    expect(assessComplexity('Plan my week around my assignment deadlines').complex).toBe(true);
    expect(domainsIn('email my professor about the quiz')).toEqual(
      expect.arrayContaining(['email', 'academic']),
    );
  });
  it('escalates on repeated failure signals and not before', () => {
    const base = { strikes: 0, toolFailures: 0, answerRejections: 0, malformedAnswers: 0 };
    expect(escalationReason(base)).toBeUndefined();
    expect(escalationReason({ ...base, strikes: 1, toolFailures: 1 })).toBeUndefined();
    expect(escalationReason({ ...base, strikes: 2 })).toMatch(/invalid/);
    expect(escalationReason({ ...base, toolFailures: 2 })).toMatch(/tool failures/);
    expect(escalationReason({ ...base, answerRejections: 1 })).toMatch(/verification/);
  });
});

describe('chat rendering (how a person texts)', () => {
  const ledger = () => {
    const l = new EvidenceLedger();
    l.add({
      tool: 'gmail_send_draft',
      toolCallId: 'c1',
      retrievedAt: '2026-11-27T10:00:00.000Z',
      ok: true,
      sideEffect: true,
      write: true,
      verification: { status: 'unverified' },
      stale: false,
      data: {},
    });
    return l;
  };
  it('has no headings, evidence ids or source list, but still says what matters', async () => {
    const { renderChat } = await import('./answer.js');
    const l = ledger();
    const text = renderChat(
      {
        answer: 'You have two things due.',
        facts: [
          { claim: 'Quiz 3 is due Friday', evidence: ['E1'] },
          { claim: 'Lab report is due Monday', evidence: ['E1'] },
        ],
        assumptions: ['you mean this week'],
        suggestions: ['Start with the quiz'],
        unknown: ['the grade weights'],
      },
      l,
    );
    expect(text).not.toMatch(/\[E\d|Sources:|Verified:|Assumptions \(/);
    expect(text).toContain('- Quiz 3 is due Friday');
    expect(text).toContain("I'm assuming you mean this week.");
    expect(text).toContain("I couldn't find out: the grade weights.");
    expect(text).toContain(
      "I ran gmail send draft, but I couldn't confirm it actually went through.",
    );
  });
  it('never hides a tool failure', async () => {
    const { renderChat } = await import('./answer.js');
    const l = new EvidenceLedger();
    l.add({
      tool: 'lms_get_assignments',
      toolCallId: 'c2',
      retrievedAt: '2026-11-27T10:00:00.000Z',
      ok: false,
      failure: 'timeout',
      sideEffect: false,
      write: false,
      verification: { status: 'not_required' },
      stale: false,
      data: null,
    });
    expect(renderChat({ answer: 'Nothing found.' }, l)).toContain(
      'Heads up: lms get assignments timed out',
    );
  });
});

describe('chat rendering does not repeat itself', () => {
  it('drops a fact the headline already says, keeps one it does not, and adds no boilerplate for a verified action', async () => {
    const { renderChat, covers } = await import('./answer.js');
    const l = new EvidenceLedger();
    l.add({
      tool: 'responsibility_add',
      toolCallId: 'c',
      retrievedAt: '2026-11-27T10:00:00.000Z',
      ok: true,
      sideEffect: false,
      write: true,
      verification: { status: 'not_required' },
      stale: false,
      data: {},
    });
    l.add({
      tool: 'whatsapp_send_message',
      toolCallId: 'd',
      retrievedAt: '2026-11-27T10:00:00.000Z',
      ok: true,
      sideEffect: true,
      write: true,
      verification: { status: 'verified' },
      stale: false,
      data: {},
    });
    const text = renderChat(
      {
        answer: "Done, I'll remind you about cancelling ChatGPT on Sunday and Monday.",
        facts: [
          { claim: "A reminder 'Cancel ChatGPT' was created", evidence: ['E1'] },
          { claim: 'Reminders are set for Sunday and Monday morning', evidence: ['E1'] },
          { claim: 'The plan renews on 3 December', evidence: ['E1'] },
        ],
      },
      l,
    );
    expect(
      covers(
        'I will remind you about cancelling ChatGPT on Sunday',
        'Reminder about cancelling ChatGPT on Sunday',
      ),
    ).toBe(true);
    expect(text).toContain('renews on 3 December');
    expect(text.match(/ChatGPT/g)!.length).toBe(1);
    expect(text).not.toMatch(/done, and I checked|I ran/i);
  });
});

describe('command output as evidence', () => {
  const claim = 'Your latest commit is in owner/repo.';
  const codes = (tool: string, data: unknown) => {
    const l = new EvidenceLedger();
    ev(l, tool, data);
    return checkPlain(claim, ctx(l)).map((v) => v.code);
  };

  it('a successful command supports statements about commits; failed ones and manuals do not', () => {
    expect(codes('cli_execute', { ok: true, stdout: 'owner/repo' })).toEqual([]);
    expect(codes('cli_read_output', { text: 'owner/repo' })).toEqual([]);
    expect(codes('cli_execute', { ok: false, stderr: 'x509' })).toEqual(['no_evidence_for_domain']);
    expect(codes('cli_search', { hits: [] })).toEqual(['no_evidence_for_domain']);
    expect(codes('cli_help', { usage: 'gh search commits' })).toEqual(['no_evidence_for_domain']);
  });
});
