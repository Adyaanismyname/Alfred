import type { RawMessage, RawPart } from '@alfred/integrations/google';
import { docx, pdf } from './fake-moodle.js';

export const ME = 'me@gmail.com';

export const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** An in-memory Gmail that speaks just enough of the REST API. */
export class FakeGmail {
  messages = new Map<string, RawMessage>();
  drafts = new Map<string, RawMessage>();
  failSend: 'none' | 'network' | 'refuse' = 'none';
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
    if ((m = path.match(/^\/drafts\/(.+)$/))) {
      const msg = this.drafts.get(m[1]!);
      return msg
        ? json({ id: m[1], message: msg })
        : json({ error: { message: 'Not Found' } }, 404);
    }
    return json({ error: { message: `unexpected ${path}` } }, 500);
  };
}
