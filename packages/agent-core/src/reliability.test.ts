import { describe, expect, it } from 'vitest';
import type { LlmMessage } from '@alfred/llm-provider';
import { confirmationLines } from './confirm.js';
import { EvidenceLedger, isStale } from './evidence.js';
import { checkReply, numbersIn, unsupportedFigures } from './grounding.js';
import { escalationReason } from './routing.js';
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

describe('shadow checks: domains', () => {
  it('information crosses systems, and unrelated sources support nothing', () => {
    const l = new EvidenceLedger();
    ev(l, 'gmail_list_unread', { messages: [{ subject: 'Quiz 2 moved to 2026-12-03' }] });
    expect(checkReply('An email says Quiz 2 moved to 2026-12-03.', ctx(l))).toEqual([]);
    expect(checkReply('The diff touches three files.', ctx(l)).map((v) => v.code)).toContain(
      'no_evidence_for_domain',
    );
  });
  it('"calendar days" is arithmetic wording, not a claim about the calendar', () => {
    expect(checkReply('That date is five calendar days away.', ctx(new EvidenceLedger()))).toEqual(
      [],
    );
    expect(
      checkReply('You have a meeting tomorrow.', ctx(new EvidenceLedger())).map((v) => v.code),
    ).toContain('no_evidence_for_domain');
  });
});

describe('shadow checks: plain text', () => {
  it('chit-chat passes; unsupported data claims do not', () => {
    const l = new EvidenceLedger();
    expect(checkReply('Hello! How can I help you today?', ctx(l))).toEqual([]);
    expect(
      checkReply('You have 4 unread emails from your supervisor.', ctx(l)).map((v) => v.code),
    ).toEqual(expect.arrayContaining(['no_evidence_for_domain', 'unsupported_figure']));
  });
  it('arithmetic done by the model is flagged; the same result from a tool is not', () => {
    const l = new EvidenceLedger();
    expect(unsupportedFigures('The average is 88.5', ctx(l))).toEqual([88.5]);
    ev(l, 'util_calculate', { expression: 'avg(85, 92)', value: 88.5 });
    expect(unsupportedFigures('The average is 88.5', ctx(l))).toEqual([]);
  });
});

describe('shadow checks: claims of completed actions', () => {
  it('"I sent it" with nothing executed is a violation; with a verified action it is fine', () => {
    const l = new EvidenceLedger();
    expect(checkReply('I sent the note to Dr Khan.', ctx(l)).map((v) => v.code)).toContain(
      'unverified_action_claim',
    );
    ev(l, 'demo_send_note', { queued: true }, { sideEffect: true, verified: 'verified' });
    expect(checkReply('I sent the note to Dr Khan.', ctx(l))).toEqual([]);
  });
  it('saying a draft was made needs a draft to have been made', () => {
    const l = new EvidenceLedger();
    for (const claim of [
      "I've drafted that for you.",
      'I\u2019ve drafted that for you.',
      'The message has been drafted.',
    ])
      expect(
        checkReply(claim, ctx(l)).map((v) => v.code),
        claim,
      ).toContain('unverified_action_claim');
    ev(l, 'gmail_create_draft', { draftId: 'r1' }, { write: true });
    expect(checkReply("I've drafted that for you.", ctx(l))).toEqual([]);
  });
  it('executed-but-unverified must be worded as such', () => {
    const l = new EvidenceLedger();
    ev(l, 'demo_send_note', { queued: true }, { sideEffect: true, verified: 'unavailable' });
    expect(checkReply('I sent the note.', ctx(l)).map((v) => v.code)).toContain(
      'unverified_action_claim',
    );
    expect(
      checkReply('The note was sent, but I could not verify it independently.', ctx(l)),
    ).toEqual([]);
  });
  it('questions, intentions and pending approvals are not claims', () => {
    const l = new EvidenceLedger();
    expect(checkReply('I can send the note once you approve it.', ctx(l))).toEqual([]);
    expect(checkReply('Shall I send it?', ctx(l))).toEqual([]);
  });
});

describe('confirmations are built from the execution record', () => {
  it('names what the action was about and how it was verified', () => {
    const l = new EvidenceLedger();
    ev(
      l,
      'gmail_send_draft',
      { to: ['a@b.com'], subject: 'Lab\nreport' },
      { sideEffect: true, verified: 'verified' },
    );
    l.add({
      tool: 'cli_execute_write',
      toolCallId: 'c',
      retrievedAt: '',
      ok: true,
      sideEffect: true,
      verification: { status: 'unavailable' },
      stale: false,
      args: { program: 'gh', args: ['issue', 'close', '4'] },
      data: { ok: false, stderr: 'denied' },
    });
    expect(confirmationLines(l)).toEqual([
      'Confirmed: gmail send draft (a@b.com · Lab report).',
      'Failed: cli execute write (gh issue close 4) did not report success.',
    ]);
  });
  it('lookups and successful internal changes add nothing; a failed change is listed until redone', () => {
    const l = new EvidenceLedger();
    ev(l, 'gmail_search_messages', {}, { ok: false, failure: 'timeout' });
    ev(l, 'responsibility_add', {}, { write: true });
    ev(l, 'gmail_create_draft', {}, { ok: false, failure: 'tool_error', write: true });
    expect(confirmationLines(l)).toEqual(['Failed: gmail create draft did not report success.']);
    ev(l, 'gmail_create_draft', { draftId: 'r1' }, { write: true });
    expect(confirmationLines(l)).toEqual([]);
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
  it('escalates on repeated failure signals and not before', () => {
    const base = { strikes: 0, toolFailures: 0 };
    expect(escalationReason(base)).toBeUndefined();
    expect(escalationReason({ strikes: 1, toolFailures: 1 })).toBeUndefined();
    expect(escalationReason({ ...base, strikes: 2 })).toMatch(/invalid/);
    expect(escalationReason({ ...base, toolFailures: 2 })).toMatch(/tool failures/);
  });
});

describe('command output as evidence', () => {
  const claim = 'Your latest commit is in owner/repo.';
  const codes = (tool: string, data: unknown) => {
    const l = new EvidenceLedger();
    ev(l, tool, data);
    return checkReply(claim, ctx(l)).map((v) => v.code);
  };

  it('a successful command supports statements about commits; failed ones and manuals do not', () => {
    expect(codes('cli_execute', { ok: true, stdout: 'owner/repo' })).toEqual([]);
    expect(codes('cli_read_output', { text: 'owner/repo' })).toEqual([]);
    expect(codes('cli_execute', { ok: false, stderr: 'x509' })).toEqual(['no_evidence_for_domain']);
    expect(codes('cli_search', { hits: [] })).toEqual(['no_evidence_for_domain']);
    expect(codes('cli_help', { usage: 'gh search commits' })).toEqual(['no_evidence_for_domain']);
  });
});
