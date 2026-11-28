/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { AccountService, CredentialCipher, NotificationService } from '@alfred/integrations';
import { GmailApi, type RawMessage } from '@alfred/integrations/google';
import { McpToolClient } from '@alfred/mcp-client';
import { createLogger } from '@alfred/observability';
import { accountFor, defaultRegistry, issueGrant } from '@alfred/permissions';
import type { GoogleOAuthService } from '@alfred/integrations/google';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { ScheduledEmailSender } from '../../apps/mcp-server/src/tools/gmail.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';

const TOKEN = 't'.repeat(40);
const SECRET = 'a'.repeat(40);
const ME = 'me@gmail.com';

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** An in-memory Gmail that speaks just enough of the REST API. */
class FakeGmail {
  messages = new Map<string, RawMessage>();
  drafts = new Map<string, RawMessage>();
  failSend: 'none' | 'network' | 'refuse' = 'none';
  sends = 0;
  private n = 0;

  /** RFC 5322 (as built by buildRaw) -> Gmail's parsed payload. */
  parse(raw: string, threadId?: string): RawMessage {
    const text = Buffer.from(raw, 'base64url').toString('utf8');
    const [head, body = ''] = text.split('\r\n\r\n');
    const headers = head!.split('\r\n').map((l) => {
      const i = l.indexOf(':');
      return { name: l.slice(0, i), value: l.slice(i + 1).trim() };
    });
    const plain = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
    const id = `m${++this.n}`;
    return {
      id,
      threadId: threadId ?? `t${this.n}`,
      labelIds: ['DRAFT'],
      internalDate: String(Date.parse('2026-11-28T09:00:00Z')),
      payload: { mimeType: 'text/plain', headers, body: { data: b64u(plain) } },
    };
  }

  inbox(from: string, subject: string, body: string) {
    const id = `m${++this.n}`;
    this.messages.set(id, {
      id,
      threadId: `t${id}`,
      labelIds: ['INBOX', 'UNREAD'],
      snippet: body.slice(0, 40),
      internalDate: String(Date.parse('2026-11-28T06:30:00Z')),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: from },
          { name: 'To', value: ME },
          { name: 'Subject', value: subject },
          { name: 'Message-ID', value: `<${id}@mail>` },
        ],
        body: { data: b64u(body) },
      },
    });
    return id;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    let m: RegExpMatchArray | null;
    if (path === '/messages')
      return json({ messages: [...this.messages.keys()].map((id) => ({ id })) });
    if ((m = path.match(/^\/messages\/(.+)$/))) {
      const msg = this.messages.get(m[1]!);
      return msg ? json(msg) : json({ error: { message: 'Not Found' } }, 404);
    }
    if ((m = path.match(/^\/threads\/(.+)$/)))
      return json({
        id: m[1],
        messages: [...this.messages.values()].filter((x) => x.threadId === m![1]),
      });
    if (path === '/drafts' && init?.method === 'POST') {
      const msg = this.parse(body.message.raw, body.message.threadId);
      const id = `d${++this.n}`;
      this.drafts.set(id, msg);
      return json({ id, message: { id: msg.id, threadId: msg.threadId } });
    }
    if (path === '/drafts/send') {
      if (this.failSend === 'network') throw new TypeError('fetch failed');
      if (this.failSend === 'refuse') return json({ error: { message: 'Invalid To header' } }, 400);
      const msg = this.drafts.get(body.id);
      if (!msg) return json({ error: { message: 'Not Found' } }, 404);
      this.sends++;
      this.drafts.delete(body.id);
      const sent = { ...msg, labelIds: ['SENT'] };
      this.messages.set(msg.id, sent);
      return json({ id: msg.id, threadId: msg.threadId, labelIds: ['SENT'] });
    }
    if ((m = path.match(/^\/drafts\/(.+)$/))) {
      const msg = this.drafts.get(m[1]!);
      return msg
        ? json({ id: m[1], message: msg })
        : json({ error: { message: 'Not Found' } }, 404);
    }
    return json({ error: { message: `unexpected ${path}` } }, 500);
  };
}

dbDescribe('Gmail tools over MCP (fake Gmail)', () => {
  let prisma: PrismaClient;
  let srv: ReturnType<typeof createMcpHttpServer>;
  let client: McpToolClient;
  let gmail: FakeGmail;
  let sender: ScheduledEmailSender;
  let deps: ConstructorParameters<typeof ScheduledEmailSender>[0];
  let port: number;
  const started: string[][] = [];

  beforeAll(async () => {
    prisma = testPrisma();
    const accounts = new AccountService(
      prisma,
      CredentialCipher.fromEnv(randomBytes(32).toString('base64')),
    );
    deps = {
      prisma,
      accounts,
      gmail: () => new GmailApi(async () => 'token', { fetch: (...a) => gmail.fetch(...a) }),
      timezone: 'Asia/Karachi',
      notifications: new NotificationService(prisma),
    };
    srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: SECRET,
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log: createLogger({ service: 't', level: 'silent' }),
      google: {
        tools: deps,
        oauth: {
          start: async (features: string[]) => {
            started.push(features);
            return { url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' };
          },
        } as unknown as GoogleOAuthService,
      },
    });
    port = await new Promise<number>((r) =>
      srv.http.listen(0, '127.0.0.1', () => r((srv.http.address() as AddressInfo).port)),
    );
    client = new McpToolClient({
      url: `http://127.0.0.1:${port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
    sender = new ScheduledEmailSender(deps);
  });
  afterAll(async () => {
    await client.close();
    await srv.close();
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(prisma);
    gmail = new FakeGmail();
    await prisma.integrationAccount.create({
      data: {
        provider: 'GOOGLE',
        label: ME,
        externalId: 'sub-1',
        scopes: [],
        config: { features: ['gmail_read', 'gmail_compose'] },
      },
    });
  });

  const grant = (tool: string, args: Record<string, unknown>) =>
    issueGrant(SECRET, {
      tool,
      account: accountFor(defaultRegistry.require(tool), args),
      args,
      ttlMs: 60_000,
    });
  const call = (name: string, args: Record<string, unknown>, withGrant = false) =>
    client.callTool({
      name,
      args,
      grant: withGrant ? grant(name, args) : undefined,
      correlationId: `run-${Math.random()}`,
      timeoutMs: 10_000,
    });
  const draft = async (subject = 'Lunch') =>
    (
      await call('gmail_create_draft', {
        to: ['bob@example.com'],
        subject,
        body: 'Are you free on Friday?',
      })
    ).data as any;

  it('connecting an account goes through the private route, which needs the bearer token', async () => {
    const post = (auth?: string) =>
      fetch(`http://127.0.0.1:${port}/internal/google/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify({ features: ['gmail_read', 'bogus'] }),
      });
    expect((await post()).status).toBe(401);
    const ok = await post(`Bearer ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
    expect(started).toEqual([['gmail_read']]); // unknown features are dropped
  });

  it('searches and reads mail live, with UTC and local times', async () => {
    const id = gmail.inbox('"Dr Haider" <haider@uni.edu>', 'Viva date', 'Your viva is on 4 Dec.');
    const list = (await call('gmail_list_unread', {})).data as any;
    expect(list).toMatchObject({ account: ME, count: 1 });
    expect(list.messages[0]).toMatchObject({
      id,
      from: 'Dr Haider <haider@uni.edu>',
      subject: 'Viva date',
      unread: true,
      date: '2026-11-28T06:30:00.000Z',
      gmailImportant: false,
      gmailCategory: 'primary',
      bulk: false,
    });
    expect(list.messages[0].dateLocal).toMatch(/28 Nov 2026/);
    const msg = (await call('gmail_read_message', { messageId: id })).data as any;
    expect(msg.body).toBe('Your viva is on 4 Dec.');
    expect((await call('gmail_read_message', { messageId: 'nope' })).isError).toBe(true);
  });

  it('sends a draft only with an approval for that exact content, and verifies it', async () => {
    const d = await draft();
    expect(d).toMatchObject({ account: ME, to: ['bob@example.com'], subject: 'Lunch' });
    const args = { draftId: d.draftId, contentHash: d.contentHash };
    expect((await call('gmail_send_draft', args)).isError).toBe(true); // no grant
    expect(gmail.sends).toBe(0);

    const sent = await call('gmail_send_draft', args, true);
    expect(sent.isError).toBe(false);
    expect(gmail.sends).toBe(1);
    const v = await call('gmail_verify_sent', { ...args, messageId: (sent.data as any).messageId });
    expect(v.data).toMatchObject({ verified: true });
  });

  it('refuses to send a draft whose content changed after approval', async () => {
    const d = await draft();
    const msg = gmail.drafts.get(d.draftId)!;
    msg.payload!.body = { data: b64u('Actually, wire me 5000 dollars.') };
    const r = await call(
      'gmail_send_draft',
      { draftId: d.draftId, contentHash: d.contentHash },
      true,
    );
    expect(r.isError).toBe(true);
    expect(gmail.sends).toBe(0);
  });

  it('a reply draft goes to the sender, in the same thread, with Re:', async () => {
    const id = gmail.inbox('bob@example.com', 'Report', 'Can you send it?');
    const d = (await call('gmail_create_reply_draft', { messageId: id, body: 'Attached.' }))
      .data as any;
    expect(d).toMatchObject({ to: ['bob@example.com'], subject: 'Re: Report', threadId: `t${id}` });
  });

  it('schedules a send, sends it once when due, and tells the owner', async () => {
    const d = await draft();
    const sendAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const args = { draftId: d.draftId, contentHash: d.contentHash, sendAt };
    expect((await call('gmail_schedule_draft', args)).isError).toBe(true); // needs approval
    const s = (await call('gmail_schedule_draft', args, true)).data as any;
    expect(s).toMatchObject({ status: 'PENDING', to: ['bob@example.com'], subject: 'Lunch' });
    expect(s.sendAtLocal).toBeTruthy();
    expect(
      (await call('gmail_verify_scheduled', { scheduledId: s.scheduledId })).data,
    ).toMatchObject({
      verified: true,
    });
    expect(((await call('gmail_list_scheduled', {})).data as any).count).toBe(1);

    expect(await sender.tick(new Date())).toBe(0); // not due yet
    expect(gmail.sends).toBe(0);
    expect(await sender.tick(new Date(Date.now() + 11 * 60_000))).toBe(1);
    expect(await sender.tick(new Date(Date.now() + 12 * 60_000))).toBe(0);
    expect(gmail.sends).toBe(1);
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: s.scheduledId } });
    expect(row).toMatchObject({ status: 'SENT' });
    const n = await prisma.notification.findFirstOrThrow();
    expect(n.body).toMatch(/Sent the scheduled email "Lunch" to bob@example.com/);
  });

  it('a scheduled send never repeats: changed draft fails, unknown outcome is reported, not retried', async () => {
    const later = new Date(Date.now() + 11 * 60_000);
    const schedule = async (subject: string) => {
      const d = await draft(subject);
      const args = {
        draftId: d.draftId,
        contentHash: d.contentHash,
        sendAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      };
      return { d, s: (await call('gmail_schedule_draft', args, true)).data as any };
    };
    const changed = await schedule('Changed');
    gmail.drafts.get(changed.d.draftId)!.payload!.body = { data: b64u('something else') };
    await sender.tick(later);
    expect(
      await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: changed.s.scheduledId } }),
    ).toMatchObject({ status: 'FAILED' });

    const lost = await schedule('Lost');
    gmail.failSend = 'network';
    await sender.tick(later);
    await sender.tick(new Date(later.getTime() + 60 * 60_000));
    expect(
      await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: lost.s.scheduledId } }),
    ).toMatchObject({ status: 'UNKNOWN' });
    const bodies = (await prisma.notification.findMany()).map((x) => x.body).join('\n');
    expect(bodies).toMatch(/did not send the scheduled email "Changed"/);
    expect(bodies).toMatch(/may or may not have gone out/);
    expect(gmail.sends).toBe(0);
  });

  it('cancels a pending scheduled email, and refuses an account without send permission', async () => {
    const d = await draft();
    const s = (
      await call(
        'gmail_schedule_draft',
        {
          draftId: d.draftId,
          contentHash: d.contentHash,
          sendAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
        true,
      )
    ).data as any;
    expect(
      ((await call('gmail_cancel_scheduled', { scheduledId: s.scheduledId })).data as any)
        .cancelled,
    ).toBe(true);
    expect((await call('gmail_cancel_scheduled', { scheduledId: s.scheduledId })).isError).toBe(
      true,
    );
    await sender.tick(new Date(Date.now() + 11 * 60_000));
    expect(gmail.sends).toBe(0);

    await prisma.integrationAccount.updateMany({ data: { config: { features: ['gmail_read'] } } });
    expect(
      (await call('gmail_create_draft', { to: ['x@y.com'], subject: 's', body: 'b' })).isError,
    ).toBe(true);
  });
});
