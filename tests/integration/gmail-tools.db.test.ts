/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { ApprovalService, RunService, TaskService } from '@alfred/task-engine';
import {
  AccountService,
  ArtifactStore,
  CredentialCipher,
  NotificationService,
} from '@alfred/integrations';
import { GmailApi, type RawMessage, type RawPart } from '@alfred/integrations/google';
import { McpToolClient } from '@alfred/mcp-client';
import { createLogger } from '@alfred/observability';
import { accountFor, defaultRegistry, issueGrant } from '@alfred/permissions';
import type { GoogleOAuthService } from '@alfred/integrations/google';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { ScheduledEmailSender } from '../../apps/mcp-server/src/tools/gmail.js';
import { dbDescribe, resetDb, testPrisma } from '../helpers/db.js';
import { describeApproval } from '../../packages/whatsapp/src/index.js';
import { docx, pdf } from '../helpers/fake-moodle.js';

const TOKEN = 't'.repeat(40);
const SECRET = 'a'.repeat(40);
const ME = 'me@gmail.com';

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** An in-memory Gmail that speaks just enough of the REST API. */
class FakeGmail {
  messages = new Map<string, RawMessage>();
  drafts = new Map<string, RawMessage>();
  failSend: 'none' | 'network' | 'refuse' = 'none';
  failDelete = false;
  sends = 0;
  files = new Map<string, Buffer>();
  downloads = 0;
  tokenExpired = false;
  /** Messages whose payload is rebuilt on every read (fresh attachment ids, like Gmail). */
  dynamic = new Map<string, () => RawMessage>();
  private n = 0;

  /** One MIME entity (as built by buildRaw) -> Gmail's parsed part; attached files go to the attachment store. */
  part(text: string, partId: string): RawPart {
    const at = text.indexOf('\r\n\r\n');
    const head = text.slice(0, at);
    const body = text.slice(at + 4);
    const headers = head.split('\r\n').map((l) => {
      const i = l.indexOf(':');
      return { name: l.slice(0, i), value: l.slice(i + 1).trim() };
    });
    const type = headers.find((h) => h.name === 'Content-Type')?.value ?? 'text/plain';
    const boundary = /boundary="([^"]+)"/.exec(type)?.[1];
    if (boundary)
      return {
        partId,
        mimeType: 'multipart/mixed',
        headers,
        parts: body
          .split(`--${boundary}`)
          .slice(1, -1)
          .map((p, i) =>
            this.part(
              p.replace(/^\r\n/, '').replace(/\r\n$/, ''),
              partId ? `${partId}.${i}` : `${i}`,
            ),
          ),
      };
    const data = Buffer.from(body.replace(/\r\n/g, ''), 'base64');
    const disp = headers.find((h) => h.name === 'Content-Disposition')?.value ?? '';
    const m = /filename="([^"]*)"/.exec(disp) ?? /filename\*=UTF-8''(\S+)/.exec(disp);
    if (!m)
      return {
        partId,
        mimeType: type.split(';')[0],
        headers,
        body: { data: data.toString('base64url') },
      };
    const aid = `att-${++this.n}`;
    this.files.set(aid, data);
    return {
      partId,
      mimeType: type.split(';')[0],
      filename: decodeURIComponent(m[1]!),
      headers,
      body: { attachmentId: aid, size: data.length },
    };
  }

  /** RFC 5322 (as built by buildRaw) -> Gmail's parsed message. */
  parse(raw: string, threadId?: string): RawMessage {
    const id = `m${++this.n}`;
    return {
      id,
      threadId: threadId ?? `t${this.n}`,
      labelIds: ['DRAFT'],
      internalDate: String(Date.parse('2026-11-28T09:00:00Z')),
      payload: this.part(Buffer.from(raw, 'base64url').toString('utf8'), ''),
    };
  }
  uploads = 0;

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

  /** A professor's email: a PDF sent as octet-stream without extension, a CV in a forwarded email, a logo. */
  withFiles(from: string, subject: string) {
    const id = this.inbox(from, subject, 'Please find the assignment attached.');
    const msg = this.messages.get(id)!;
    // Gmail hands out a new attachment id on every read of the message
    const att = (key: string) => {
      const aid = `${key}-${++this.n}`;
      this.files.set(aid, this.files.get(key)!);
      return aid;
    };
    this.files.set('pdf', pdf(['Assignment 3: due Friday']));
    this.files.set('cv', docx(['Curriculum vitae']));
    this.files.set('logo', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
    const parts = () => [
      { partId: '0', mimeType: 'text/plain', body: { data: b64u('Please find it attached.') } },
      {
        partId: '1',
        mimeType: 'application/octet-stream',
        filename: 'Assignment 3',
        headers: [{ name: 'Content-Disposition', value: 'attachment' }],
        body: { attachmentId: att('pdf'), size: this.files.get('pdf')!.length },
      },
      {
        partId: '2',
        mimeType: 'message/rfc822',
        body: { size: 0 },
        parts: [
          {
            partId: '2.1',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            filename: 'Ali CV.docx',
            body: { attachmentId: att('cv'), size: this.files.get('cv')!.length },
          },
        ],
      },
      {
        partId: '3',
        mimeType: 'image/png',
        filename: 'logo.png',
        headers: [{ name: 'Content-ID', value: '<logo>' }],
        body: { attachmentId: att('logo'), size: 6 },
      },
    ];
    const headers = msg.payload!.headers;
    this.dynamic.set(id, () => ({
      ...msg,
      payload: { headers, mimeType: 'multipart/mixed', parts: parts() },
    }));
    return id;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^(\/upload)?\/gmail\/v1\/users\/me/, '');
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    const upload = url.pathname.startsWith('/upload/');
    const body = init?.body && !upload ? JSON.parse(String(init.body)) : undefined;
    let m: RegExpMatchArray | null;
    if (this.tokenExpired) return json({ error: { message: 'Invalid Credentials' } }, 401);
    if ((m = path.match(/^\/messages\/([^/]+)\/attachments\/(.+)$/))) {
      const data = this.files.get(decodeURIComponent(m[2]!));
      if (!data) return json({ error: { message: 'Not Found' } }, 404);
      this.downloads++;
      return json({ size: data.length, data: data.toString('base64url') });
    }
    if (path === '/messages')
      return json({ messages: [...this.messages.keys()].map((id) => ({ id })) });
    if ((m = path.match(/^\/messages\/(.+)$/))) {
      const msg = this.dynamic.get(m[1]!)?.() ?? this.messages.get(m[1]!);
      return msg ? json(msg) : json({ error: { message: 'Not Found' } }, 404);
    }
    if ((m = path.match(/^\/threads\/(.+)$/)))
      return json({
        id: m[1],
        messages: [...this.messages.values()].filter((x) => x.threadId === m![1]),
      });
    if (path === '/drafts' && upload && url.searchParams.get('uploadType') === 'multipart') {
      // multipart/related: JSON metadata, then the message as message/rfc822
      this.uploads++;
      const text = Buffer.from(init!.body as Uint8Array).toString('utf8');
      const boundary = /boundary=(\S+)/.exec(new Headers(init!.headers).get('content-type')!)![1]!;
      const [metaPart, msgPart] = text.split(`--${boundary}`).slice(1, 3);
      const meta = JSON.parse(metaPart!.split('\r\n\r\n')[1]!);
      const rfc822 = msgPart!.slice(msgPart!.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
      const msg = this.parse(Buffer.from(rfc822).toString('base64url'), meta.message.threadId);
      const id = `d${++this.n}`;
      this.drafts.set(id, msg);
      return json({ id, message: { id: msg.id, threadId: msg.threadId } });
    }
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
    if (init?.method === 'DELETE' && (m = path.match(/^\/drafts\/(.+)$/))) {
      if (this.failDelete) return json({ error: { message: 'Backend Error' } }, 500);
      if (!this.drafts.delete(m[1]!)) return json({ error: { message: 'Not Found' } }, 404);
      return new Response(null, { status: 204 });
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
      artifacts: new ArtifactStore(prisma, { maxBytes: 64 * 1024 }),
    };
    srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: SECRET,
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: 'Asia/Karachi',
      log: createLogger({ service: 't', level: 'silent' }),
      assistant: { prisma, timezone: 'Asia/Karachi', artifacts: deps.artifacts },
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

  it('attaches a stored file to an email, shows it for approval, and verifies the sent copy has it', async () => {
    // the file the owner sent on WhatsApp earlier ("the attachment")
    const file = await deps.artifacts.put({
      direction: 'IN',
      source: 'whatsapp',
      filename: 'Alfred demo ☕.pdf',
      mimeType: 'application/pdf',
      data: pdf(['Alfred demo']),
    });
    const r = await call('gmail_create_draft', {
      to: ['friend@seecs.edu.pk'],
      subject: 'alfred be moving maddd',
      body: 'bro alfred be moving maddddddd',
      attachmentIds: [file.id],
    });
    expect(r.isError).toBe(false);
    const d = r.data as any;
    expect(gmail.uploads).toBe(1); // a message with files goes through the upload endpoint
    expect(d.attachments).toEqual([
      { filename: 'Alfred demo ☕.pdf', mimeType: 'application/pdf', size: file.sizeBytes },
    ]);
    expect(d.body).toBe('bro alfred be moving maddddddd');
    const stored = [...gmail.files.values()].at(-1)!;
    expect(stored.equals(Buffer.from(pdf(['Alfred demo'])))).toBe(true);
    // the WhatsApp approval shows the file
    const prompt = describeApproval({
      tool: 'gmail_send_draft',
      account: ME,
      args: { draftId: d.draftId, contentHash: d.contentHash },
      preview: (await call('gmail_get_draft', { draftId: d.draftId })).data,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(prompt).toMatch(/Attached: Alfred demo ☕\.pdf \(1 KB\)/);
    const args = { draftId: d.draftId, contentHash: d.contentHash };
    const sent = await call('gmail_send_draft', args, true);
    expect(sent.isError).toBe(false);
    const v = await call('gmail_verify_sent', { ...args, messageId: (sent.data as any).messageId });
    expect(v.data).toMatchObject({ verified: true });
  });

  it('an attachment is part of what is approved, and unknown file ids write no draft', async () => {
    const file = await deps.artifacts.put({
      direction: 'OUT',
      source: 'generated',
      filename: 'notes.txt',
      mimeType: 'text/plain',
      data: new TextEncoder().encode('hello'),
    });
    const plain = (await call('gmail_create_draft', { to: ['a@b.com'], subject: 'S', body: 'B' }))
      .data as any;
    const withFile = (
      await call('gmail_create_draft', {
        to: ['a@b.com'],
        subject: 'S',
        body: 'B',
        attachmentIds: [file.id],
      })
    ).data as any;
    expect(withFile.contentHash).not.toBe(plain.contentHash);
    // approving the draft without the file does not let the one with the file go out
    const r = await call(
      'gmail_send_draft',
      { draftId: withFile.draftId, contentHash: plain.contentHash },
      true,
    );
    expect(r.isError).toBe(true);
    expect(gmail.sends).toBe(0);
    const before = gmail.drafts.size;
    const bad = await call('gmail_create_draft', {
      to: ['a@b.com'],
      subject: 'S',
      body: 'B',
      attachmentIds: ['00000000-0000-4000-8000-000000000000'],
    });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.data)).toMatch(/no stored file/);
    expect(gmail.drafts.size).toBe(before);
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

  it('lists attachments without bodies, at any MIME depth, with embedded images marked', async () => {
    const id = gmail.withFiles('Dr. Khan <khan@nust.edu.pk>', 'Assignment 3');
    const plain = gmail.inbox('x@y.z', 'No files', 'hello');
    const r = (await call('gmail_list_attachments', { messageIds: [id, plain, 'gone'] }))
      .data as any;
    expect(r.notFound).toEqual(['gone']);
    const files = r.messages.find((m: any) => m.messageId === id).attachments;
    expect(files.map((f: any) => [f.part, f.filename, f.inline])).toEqual([
      ['1', 'Assignment 3', false],
      ['2.1', 'Ali CV.docx', false],
      ['3', 'logo.png', true],
    ]);
    expect(JSON.stringify(r)).not.toContain('Please find'); // no body text
    expect(r.messages.find((m: any) => m.messageId === plain).attachments).toEqual([]);
    expect(gmail.downloads).toBe(0);
  });

  it('downloads every attached file into storage once, fixes names and types, and sends them on WhatsApp', async () => {
    const id = gmail.withFiles('Dr. Khan <khan@nust.edu.pk>', 'Assignment 3');
    const r = (await call('gmail_get_attachments', { messageId: id })).data as any;
    expect(r.skipped).toEqual([]);
    expect(r.files.map((f: any) => [f.part, f.filename, f.mimeType, f.readable])).toEqual([
      ['1', 'Assignment 3.pdf', 'application/pdf', true],
      [
        '2.1',
        'Ali CV.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        true,
      ],
    ]); // the embedded logo is not "an attachment from that email"
    expect(gmail.downloads).toBe(2);
    expect(JSON.stringify(r)).not.toMatch(/JVBER|base64/); // no file content in the result
    // asked again (a follow-up): nothing is downloaded again, the same artifacts come back
    const again = (await call('gmail_get_attachments', { messageId: id, parts: ['1'] }))
      .data as any;
    expect(again.files[0].id).toBe(r.files[0].id);
    expect(gmail.downloads).toBe(2);
    const stored = await prisma.attachment.findUniqueOrThrow({ where: { id: r.files[0].id } });
    expect(stored).toMatchObject({ source: 'gmail', sourceRef: `${id}/1` });
    expect(stored.text).toMatch(/Assignment 3: due Friday/);

    const sent = (await call('artifact_send', { ids: r.files.map((f: any) => f.id) })).data as any;
    expect(sent.files.map((f: any) => f.status)).toEqual(['queued', 'queued']);
    const out = await prisma.channelOutbound.findMany({ orderBy: { createdAt: 'asc' } });
    expect(out.map((o) => [o.attachmentId, o.recipient])).toEqual([
      [r.files[0].id, null],
      [r.files[1].id, null],
    ]);
  });

  it('explains unknown parts, oversized files and an expired Google sign-in instead of failing silently', async () => {
    const id = gmail.withFiles('Dr. Khan <khan@nust.edu.pk>', 'Assignment 3');
    const bad = await call('gmail_get_attachments', { messageId: id, parts: ['9'] });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.data)).toMatch(/no attachment part 9.*1 \(Assignment 3\)/);
    const big = gmail.withFiles('Dr. Khan <khan@nust.edu.pk>', 'Huge');
    gmail.files.set('pdf', Buffer.alloc(100 * 1024, 1)); // over the 64 KB limit of this suite
    const r = (await call('gmail_get_attachments', { messageId: big, parts: ['1'] })).data as any;
    expect(r.files).toEqual([]);
    expect(r.skipped[0].reason).toMatch(/over the 0 MB limit/);
    gmail.tokenExpired = true;
    const expired = await call('gmail_get_attachments', { messageId: id });
    expect(expired.isError).toBe(true);
    expect(JSON.stringify(expired.data)).toMatch(/Google refused access/);
  });

  /** A run that asked the owner whether to send this draft and is waiting for the answer. */
  const waitingApproval = async (draftId: string, contentHash: string, accountArg?: string) => {
    const tasks = new TaskService(prisma);
    const run = await new RunService(prisma, tasks).start({
      message: 'send it',
      origin: 'whatsapp',
    });
    await prisma.task.update({ where: { id: run.taskId }, data: { status: 'WAITING_APPROVAL' } });
    await prisma.agentRun.update({
      where: { id: run.runId },
      data: { status: 'WAITING_APPROVAL' },
    });
    const approvals = new ApprovalService(prisma, tasks, { secret: SECRET });
    const [a] = await approvals.createPending(run.runId, [
      {
        toolCallId: `c-${Math.random()}`,
        tool: 'gmail_send_draft',
        args: { draftId, contentHash, ...(accountArg ? { account: accountArg } : {}) },
        actionHash: 'h',
        reason: 'needs approval',
      },
    ]);
    return {
      approval: a!,
      run,
      status: async () =>
        (await prisma.approval.findUniqueOrThrow({ where: { id: a!.id } })).status,
      taskStatus: async () =>
        (await prisma.task.findUniqueOrThrow({ where: { id: run.taskId } })).status,
    };
  };

  it('asking for a change writes the new draft, deletes the old one and withdraws its pending question', async () => {
    const old = await draft('Lunch');
    const q = await waitingApproval(old.draftId, old.contentHash);
    const r = await call('gmail_create_draft', {
      to: ['bob@example.com'],
      subject: 'Lunch',
      body: 'Are you free on Friday? Signed, Adyaan',
      replacesDraftId: old.draftId,
    });
    expect(r.isError).toBe(false);
    const fresh = r.data as any;
    expect(fresh.replaced).toEqual({ draftId: old.draftId, deleted: true, approvalsClosed: 1 });
    // only the new version is left in Drafts
    expect([...gmail.drafts.keys()]).toEqual([fresh.draftId]);
    // the owner is never asked about the old one again, and its run ends quietly
    expect(await q.status()).toBe('EXPIRED');
    expect(await q.taskStatus()).toBe('CANCELLED');
    // the old version can no longer be sent, the new one can
    const oldArgs = { draftId: old.draftId, contentHash: old.contentHash };
    expect((await call('gmail_send_draft', oldArgs, true)).isError).toBe(true);
    expect(gmail.sends).toBe(0);
    const sent = await call(
      'gmail_send_draft',
      { draftId: fresh.draftId, contentHash: fresh.contentHash },
      true,
    );
    expect(sent.isError).toBe(false);
    expect(gmail.sends).toBe(1);
  });

  it('the same works for a reply draft', async () => {
    const id = gmail.inbox('bob@example.com', 'Report', 'Can you send it?');
    const first = (await call('gmail_create_reply_draft', { messageId: id, body: 'Attached.' }))
      .data as any;
    const second = (
      await call('gmail_create_reply_draft', {
        messageId: id,
        body: 'Attached, thanks.',
        replacesDraftId: first.draftId,
      })
    ).data as any;
    expect(second.replaced).toMatchObject({ draftId: first.draftId, deleted: true });
    expect([...gmail.drafts.keys()]).toEqual([second.draftId]);
  });

  it('only a draft Alfred wrote can be replaced; nothing is written or deleted otherwise', async () => {
    const mine = await draft('Mine');
    // the owner's own draft, which Alfred never wrote
    gmail.drafts.set('theirs', gmail.drafts.get(mine.draftId)!);
    const before = gmail.drafts.size;
    const r = await call('gmail_create_draft', {
      to: ['bob@example.com'],
      subject: 'X',
      body: 'x',
      replacesDraftId: 'theirs',
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.data)).toMatch(/not a draft Alfred wrote/);
    expect(gmail.drafts.size).toBe(before);
    const del = await call('gmail_delete_draft', { draftId: 'theirs' });
    expect(del.isError).toBe(true);
    expect(gmail.drafts.has('theirs')).toBe(true);
  });

  it('a draft that is scheduled to send is not replaced or deleted until the schedule is cancelled', async () => {
    const d = await draft();
    const sendAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const s = (
      await call(
        'gmail_schedule_draft',
        { draftId: d.draftId, contentHash: d.contentHash, sendAt },
        true,
      )
    ).data as any;
    const before = gmail.drafts.size;
    for (const r of [
      await call('gmail_create_draft', {
        to: ['bob@example.com'],
        subject: 'X',
        body: 'x',
        replacesDraftId: d.draftId,
      }),
      await call('gmail_delete_draft', { draftId: d.draftId }),
    ]) {
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.data)).toMatch(/scheduled to be sent/);
    }
    expect(gmail.drafts.size).toBe(before);
    await call('gmail_cancel_scheduled', { scheduledId: s.scheduledId });
    expect((await call('gmail_delete_draft', { draftId: d.draftId })).data).toMatchObject({
      deleted: true,
    });
    expect(gmail.drafts.size).toBe(before - 1);
  });

  it('deleting a draft withdraws its question even when Gmail refuses, and says so', async () => {
    const d = await draft();
    const q = await waitingApproval(d.draftId, d.contentHash);
    gmail.failDelete = true;
    const r = (await call('gmail_delete_draft', { draftId: d.draftId })).data as any;
    expect(r).toMatchObject({ deleted: false, approvalsClosed: 1 });
    expect(gmail.drafts.has(d.draftId)).toBe(true);
    expect(await q.status()).toBe('EXPIRED');
    // an already-sent or already-deleted draft counts as gone
    gmail.failDelete = false;
    gmail.drafts.delete(d.draftId);
    expect((await call('gmail_delete_draft', { draftId: d.draftId })).data).toMatchObject({
      deleted: true,
    });
  });

  it('asking to send the same draft again replaces the earlier question, whichever way the account was spelled', async () => {
    const d = await draft();
    const first = await waitingApproval(d.draftId, d.contentHash);
    const second = await waitingApproval(d.draftId, d.contentHash, ME);
    expect(await first.status()).toBe('EXPIRED');
    expect(await first.taskStatus()).toBe('CANCELLED');
    expect(await second.status()).toBe('PENDING');
    expect(await second.taskStatus()).toBe('WAITING_APPROVAL');
    expect(await prisma.approval.count({ where: { status: 'PENDING' } })).toBe(1);
    // another draft's question is untouched
    const other = await draft('Other');
    const o = await waitingApproval(other.draftId, other.contentHash);
    expect(await second.status()).toBe('PENDING');
    expect(await o.status()).toBe('PENDING');
  });
});
