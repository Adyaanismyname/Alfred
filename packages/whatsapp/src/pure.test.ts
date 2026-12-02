import { describe, expect, it } from 'vitest';
import { authorize, canonicalId, parseAllowlist, type AuthConfig } from './identity.js';
import { matchApprovalIntent } from './intent.js';
import { splitMessage, toChatText } from './chunk.js';
import { briefApproval, describeApproval } from './approval-text.js';
import type { InboundMessage } from './types.js';

const cfg: AuthConfig = {
  allow: parseAllowlist('+92 300 1234567, 555111@lid'),
  selfChat: false,
  maxAgeMs: 30 * 60_000,
};
const NOW = 1_800_000_000_000;
const base = (o: Partial<InboundMessage> = {}): InboundMessage => ({
  id: 'm1',
  chatIds: ['923001234567@c.us'],
  replyTo: '923001234567@c.us',
  isGroup: false,
  isBroadcast: false,
  fromMe: false,
  timestampMs: NOW - 1000,
  text: 'hello',
  ...o,
});
const ctx = (o: { sent?: string[]; self?: string[] } = {}) => ({
  now: NOW,
  sentIds: new Set(o.sent ?? []),
  selfIds: new Set(o.self ?? []),
});
const why = (m: InboundMessage, c = cfg, x = ctx()) => {
  const v = authorize(m, c, x);
  return v.ok ? 'ok' : v.reason;
};

describe('identities', () => {
  it('canonicalises phone numbers, JIDs with device suffixes and LIDs', () => {
    expect(canonicalId('+92 300-1234567')).toBe('pn:923001234567');
    expect(canonicalId('923001234567:14@s.whatsapp.net')).toBe('pn:923001234567');
    expect(canonicalId('923001234567@c.us')).toBe('pn:923001234567');
    expect(canonicalId('555111@lid')).toBe('lid:555111');
    expect(canonicalId('12345-678@g.us')).toBeNull();
    expect(canonicalId('hello')).toBeNull();
  });
  it('refuses an empty or malformed allowlist', () => {
    expect(() => parseAllowlist('')).toThrow();
    expect(() => parseAllowlist('abc')).toThrow(/not a phone number/);
  });
});

describe('owner-only authorization', () => {
  it('accepts the owner by phone JID or by LID', () => {
    expect(why(base())).toBe('ok');
    expect(why(base({ chatIds: ['555111@lid'] }))).toBe('ok');
    expect(why(base({ chatIds: ['999@lid', '923001234567@c.us'] }))).toBe('ok');
  });
  it('drops everyone else, groups, broadcasts and the owner inside a group', () => {
    expect(why(base({ chatIds: ['923009999999@c.us'] }))).toBe('not_owner');
    expect(why(base({ chatIds: ['120363@g.us'], isGroup: true }))).toBe('group');
    expect(why(base({ chatIds: ['923001234567@c.us', '120363@g.us'] }))).toBe('group');
    expect(why(base({ isBroadcast: true }))).toBe('broadcast');
  });
  it('never treats its own messages as commands', () => {
    expect(why(base({ viaApi: true }))).toBe('own_echo');
    expect(why(base(), cfg, ctx({ sent: ['m1'] }))).toBe('own_echo');
    expect(why(base({ fromMe: true }))).toBe('from_me');
  });
  it('accepts fromMe only in the owner’s self-chat and only when enabled', () => {
    const self = { ...cfg, selfChat: true };
    const m = base({ fromMe: true });
    expect(why(m, self, ctx({ self: ['pn:923001234567'] }))).toBe('ok');
    expect(why(m, cfg, ctx({ self: ['pn:923001234567'] }))).toBe('from_me');
    expect(why(m, self, ctx({ self: ['pn:923007777777'] }))).toBe('from_me');
  });
  it('drops stale redeliveries and empty messages', () => {
    expect(why(base({ timestampMs: NOW - 31 * 60_000 }))).toBe('too_old');
    expect(why(base({ text: '  ' }))).toBe('empty');
  });
});

describe('natural-language approval', () => {
  const d = (t: string) => {
    const r = matchApprovalIntent(t);
    return r ? `${r.decision}:${r.scope.kind === 'index' ? r.scope.n : r.scope.kind}` : null;
  };
  it('understands plain agreement and refusal', () => {
    for (const t of [
      'yes',
      'Yes!',
      'yep',
      'ok',
      'go ahead',
      'Yes, please.',
      'do it',
      'ok send it',
      'approve',
      '👍',
      'sounds good',
      'yes go ahead please',
    ])
      expect(d(t), t).toBe('approve:only');
    for (const t of [
      'no',
      'No.',
      'nope',
      'cancel',
      "don't",
      'do not do it',
      "no don't send it",
      'stop',
      'never mind',
      '👎',
      'dont send it',
    ])
      expect(d(t), t).toBe('reject:only');
  });
  it('understands which request is meant', () => {
    expect(d('yes to all')).toBe('approve:all');
    expect(d('approve both')).toBe('approve:all');
    expect(d('yes to the second one')).toBe('approve:2');
    expect(d('no #1')).toBe('reject:1');
    expect(d('reject the last one')).toBe('reject:-1');
  });
  it('fails closed on anything that is more than a bare yes or no', () => {
    for (const t of [
      'yes but change the subject',
      'yes and also remind me tomorrow',
      'I think so',
      'what is this for?',
      'maybe',
      'yes no',
      'ok send it to alice instead',
      '',
      'please send the report to bob, yes',
    ])
      expect(d(t), t).toBeNull();
  });
});

describe('message chunking', () => {
  it('keeps short text whole and splits long text at natural boundaries', () => {
    expect(splitMessage('hi')).toEqual(['hi']);
    const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} ${'word '.repeat(30)}`).join(
      '\n\n',
    );
    const parts = splitMessage(long, 1000);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
    expect(parts.join(' ').replace(/\s+/g, ' ').trim()).toBe(long.replace(/\s+/g, ' ').trim());
    expect(splitMessage('x'.repeat(2500), 1000).every((p) => p.length <= 1000)).toBe(true);
  });
});

describe('approval prompts are built from the real arguments', () => {
  it('lists recipient, subject and expiry', () => {
    const t = describeApproval(
      {
        tool: 'gmail_send_draft',
        account: 'me@x.com',
        args: { draftId: 'd1', to: 'bob@y.com', subject: 'Hi' },
        expiresAt: new Date(NOW + 3 * 3600_000),
      },
      new Date(NOW),
    );
    expect(t).toContain('gmail send draft');
    expect(t).toContain('to: bob@y.com');
    expect(t).toContain('subject: Hi');
    expect(t).toContain('3 hours');
    expect(t).toMatch(/say yes to go ahead/);
  });

  it('an email send or schedule shows the draft itself, in local time, and warns if it changed', () => {
    const base = {
      account: 'default',
      preview: {
        account: 'me@gmail.com',
        to: ['bob@y.com'],
        cc: [],
        bcc: [],
        subject: 'Lunch',
        body: 'Free on Friday?',
        contentHash: 'h1',
      },
      expiresAt: new Date(NOW + 3600_000),
    };
    const t = describeApproval(
      {
        ...base,
        tool: 'gmail_schedule_draft',
        args: { draftId: 'd1', contentHash: 'h1', sendAt: '2026-12-01T04:00:00Z' },
      },
      new Date(NOW),
      'Asia/Karachi',
    );
    expect(t).toMatch(
      /^Want me to send this email from me@gmail.com on Tuesday, 1 December 2026 at 09:00\?/,
    );
    expect(t).toContain('To: bob@y.com\nSubject: Lunch\n\nFree on Friday?');
    expect(t).not.toContain('h1');
    const changed = describeApproval(
      { ...base, tool: 'gmail_send_draft', args: { draftId: 'd1', contentHash: 'other' } },
      new Date(NOW),
    );
    expect(changed).toMatch(/draft changed/);
  });
});

describe('a CLI write is approved as the exact command line', () => {
  it('shows program and arguments, quoted where needed', () => {
    const t = describeApproval(
      {
        tool: 'cli_execute_write',
        account: 'gh',
        args: {
          program: 'gh',
          args: ['issue', 'comment', '3', '--body', 'Fixed in #7 "today"', '--repo', 'o/r'],
        },
        expiresAt: new Date(NOW + 3600_000),
      },
      new Date(NOW),
    );
    expect(t).toBe(
      'Want me to run this on GitHub?\n\ngh issue comment 3 --body "Fixed in #7 \\"today\\"" --repo o/r\n\nSay yes to run it or no to cancel.',
    );
  });
});

describe('audio file names for speech-to-text', () => {
  it('always ends in an extension Groq accepts, derived from the mime type', async () => {
    const { audioFilename } = await import('./media/groq.js');
    expect(audioFilename('voice-AB12', 'audio/ogg; codecs=opus')).toBe('voice-AB12.ogg');
    expect(audioFilename('note', 'audio/mpeg')).toBe('note.mp3');
    expect(audioFilename('clip.oga', 'audio/ogg')).toBe('clip.ogg');
    expect(audioFilename('a.wav', 'audio/wav')).toBe('a.wav');
    expect(audioFilename('x', 'application/octet-stream')).toBe('x.ogg');
  });
});

describe('toChatText', () => {
  it('renders markdown a model slips in down to chat formatting, leaving plain text alone', () => {
    const md = [
      '## Due soon',
      '',
      '| Course | Assignment | Due |',
      '|--------|:-----------|----:|',
      '| **CS-412** | Lab 11 | 29 Nov 23:59 |',
      '| MGT-271 | Assignment 2 | 10 Dec 10:00 |',
      '',
      'Lab 11 is the **urgent** one.',
    ].join('\n');
    expect(toChatText(md)).toBe(
      [
        '*Due soon*',
        '',
        '- *CS-412* · Lab 11 · 29 Nov 23:59',
        '- MGT-271 · Assignment 2 · 10 Dec 10:00',
        '',
        'Lab 11 is the *urgent* one.',
      ].join('\n'),
    );
    const plain = 'lab 11 is due tonight at 11:59 | the rest can wait. *bold* stays, 2 * 3 = 6';
    expect(toChatText(plain)).toBe(plain);
  });
});

describe('Cloudflare speech-to-text', () => {
  const make = (reply: Response, seen: { url?: string; body?: unknown } = {}) =>
    import('./media/cloudflare.js').then(
      ({ CloudflareMedia }) =>
        new CloudflareMedia({
          accountId: 'acc1',
          apiToken: 'tok',
          sttModel: '@cf/some/whisper',
          fetch: (async (url: string, init: RequestInit) => {
            seen.url = url;
            seen.body = JSON.parse(String(init.body));
            return reply;
          }) as never,
        }),
    );

  it('sends base64 audio to the configured model and reads the text from result', async () => {
    const seen: { url?: string; body?: unknown } = {};
    const m = await make(Response.json({ success: true, result: { text: ' hello there ' } }), seen);
    expect(await m.transcribe(new Uint8Array([1, 2, 3]))).toBe('hello there');
    expect(seen.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc1/ai/run/@cf/some/whisper',
    );
    expect(seen.body).toEqual({ audio: 'AQID' });
    expect(m.canSpeak || m.canSee).toBe(false);
  });

  it('fails without echoing the response body', async () => {
    const m = await make(new Response('secret words', { status: 500 }));
    await expect(m.transcribe(new Uint8Array([1]))).rejects.toThrow(/HTTP 500$/);
  });
});

describe('choosing between several approvals', () => {
  it('names each by what it does, never by ids or hashes', () => {
    const exp = new Date(NOW + 3600_000);
    const mail = {
      tool: 'gmail_send_draft',
      account: 'default',
      args: { draftId: 'r-9014034160588522204', contentHash: 'a'.repeat(64) },
      preview: {
        to: ['bob@y.com'],
        subject: 'YOLO inference notebook',
        body: 'Hi',
        contentHash: 'b',
      },
      expiresAt: exp,
    };
    expect(briefApproval(mail)).toBe('send email to bob@y.com: "YOLO inference notebook"');
    // without a preview it still shows no hash or draft id
    const bare = briefApproval({ ...mail, preview: undefined });
    expect(bare).toBe('gmail send draft (default)');
    expect(bare).not.toMatch(/[0-9a-f]{20}|r-9014/);
    expect(briefApproval({ ...mail, tool: 'gmail_schedule_draft' })).toMatch(/^schedule email to/);
    expect(
      briefApproval({
        tool: 'coding_create_pr',
        account: 'me/demo',
        args: { repo: 'me/demo', title: 'Rate-limit login', headSha: 'f'.repeat(40) },
        expiresAt: exp,
      }),
    ).toBe('open a pull request on me/demo: "Rate-limit login"');
  });
});
