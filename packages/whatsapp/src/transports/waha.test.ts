import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InboundMessage, LinkInfo } from '../types.js';
import { WahaTransport } from './waha.js';

const KEY = 'hook-secret-0123456789';
type Call = { url: string; init?: RequestInit };

function setup(routes: Record<string, (init?: RequestInit) => Response> = {}) {
  const calls: Call[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url).replace('http://waha:3000', '');
    calls.push({ url: u, init });
    const route = Object.entries(routes).find(([k]) => u.startsWith(k));
    return route ? route[1](init) : new Response('{}', { status: 200 });
  }) as typeof fetch;
  const msgs: InboundMessage[] = [];
  const links: LinkInfo[] = [];
  const t = new WahaTransport({
    baseUrl: 'http://waha:3000',
    apiKey: 'api-key',
    hmacKey: KEY,
    fetch: f,
    retryMs: 3_600_000,
  });
  const start = () =>
    t.start({ onMessage: async (m) => void msgs.push(m), onLink: (i) => void links.push(i) });
  const hook = (body: unknown, sig?: string) => {
    const raw = Buffer.from(JSON.stringify(body));
    const good = createHmac('sha512', KEY).update(raw).digest('hex');
    return t.handleWebhook(raw, { 'x-webhook-hmac': sig ?? good });
  };
  return { t, calls, msgs, links, start, hook };
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const working = {
  '/api/sessions/default': () =>
    json({ name: 'default', status: 'WORKING', me: { id: '923001234567@c.us' } }),
};

describe('WAHA transport', () => {
  it('sends a document as base64 with its name and type, and passes delivery receipts on', async () => {
    const s = setup({ ...working, '/api/sendFile': () => json({ id: 'true_9@c.us_ABC' }) });
    const receipts: string[] = [];
    await s.t.start({
      onMessage: async () => undefined,
      onLink: () => undefined,
      onReceipt: async (id, r) => void receipts.push(`${id}:${r}`),
    });
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 1, 2, 3]);
    const r = await s.t.sendFile(
      '9@c.us',
      { data: bytes, mimetype: 'application/pdf', filename: 'Lecture 12.pdf' },
      { caption: 'Spark Streaming' },
    );
    expect(r.id).toBe('true_9@c.us_ABC');
    const call = s.calls.find((c) => c.url === '/api/sendFile')!;
    expect(JSON.parse(String(call.init!.body))).toEqual({
      session: 'default',
      chatId: '9@c.us',
      caption: 'Spark Streaming',
      file: {
        mimetype: 'application/pdf',
        filename: 'Lecture 12.pdf',
        data: Buffer.from(bytes).toString('base64'),
      },
    });
    const ack = (id: string, ack: number, fromMe = true) =>
      s.hook({ event: 'message.ack', session: 'default', payload: { id, ack, fromMe } });
    expect(await ack('true_9@c.us_ABC', 1)).toBe(200); // server: acceptance is already recorded as SENT
    await ack('true_9@c.us_ABC', 2);
    await ack('true_9@c.us_ABC', 3);
    await ack('true_9@c.us_DEF', -1);
    await ack('false_9@c.us_XYZ', 3, false); // a receipt for the owner's own message: not ours
    expect(receipts).toEqual([
      'true_9@c.us_ABC:delivered',
      'true_9@c.us_ABC:read',
      'true_9@c.us_DEF:failed',
    ]);
  });

  it('requires a real webhook secret', () => {
    expect(() => new WahaTransport({ baseUrl: 'http://x', apiKey: 'k', hmacKey: 'short' })).toThrow(
      /HMAC/,
    );
  });

  it('rejects unsigned, wrongly signed and tampered webhooks before parsing them', async () => {
    const s = setup(working);
    await s.start();
    const body = {
      event: 'message',
      session: 'default',
      payload: { id: 'a', from: '1@c.us', body: 'hi', timestamp: 1 },
    };
    expect(await s.hook(body, 'deadbeef')).toBe(401);
    expect(await s.t.handleWebhook(Buffer.from(JSON.stringify(body)), {})).toBe(401);
    const raw = Buffer.from(JSON.stringify(body));
    const sig = createHmac('sha512', KEY).update(raw).digest('hex');
    expect(
      await s.t.handleWebhook(Buffer.from(JSON.stringify({ ...body, session: 'x' })), {
        'x-webhook-hmac': sig,
      }),
    ).toBe(401);
    expect(await s.hook(body)).toBe(200);
    expect(s.msgs).toHaveLength(1);
  });

  it('turns a message webhook into an inbound message (text, timestamp in seconds, reply context)', async () => {
    const s = setup(working);
    await s.start();
    await s.hook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_923001234567@c.us_ABC',
        timestamp: 1_800_000_000,
        from: '923001234567@c.us',
        fromMe: false,
        body: 'hello',
        replyTo: { id: 'true_x_Y', body: 'earlier' },
      },
    });
    expect(s.msgs[0]).toMatchObject({
      id: 'false_923001234567@c.us_ABC',
      chatIds: ['923001234567@c.us'],
      timestampMs: 1_800_000_000_000,
      text: 'hello',
      quoted: { id: 'true_x_Y', text: 'earlier' },
      isGroup: false,
    });
  });

  it('flags groups, broadcasts and API-sent messages so the owner gate can drop them', async () => {
    const s = setup(working);
    await s.start();
    const p = (o: object) => ({
      event: 'message',
      session: 'default',
      payload: { id: `i${Math.random()}`, timestamp: 1, body: 'x', ...o },
    });
    await s.hook(p({ from: '1203@g.us' }));
    await s.hook(p({ from: 'status@broadcast' }));
    await s.hook(
      p({ from: '923001234567@c.us', fromMe: true, to: '923001234567@c.us', source: 'api' }),
    );
    expect(s.msgs.map((m) => [m.isGroup, m.isBroadcast, m.viaApi])).toEqual([
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ]);
  });

  it('resolves a hidden LID to the phone number so the allowlist still matches', async () => {
    const s = setup({
      ...working,
      '/api/default/lids/': () => json({ lid: '555@lid', pn: '923001234567@c.us' }),
    });
    await s.start();
    await s.hook({
      event: 'message',
      session: 'default',
      payload: { id: 'l1', timestamp: 1, from: '555@lid', body: 'hi' },
    });
    expect(s.msgs[0]!.chatIds).toEqual(['555@lid', '923001234567@c.us']);
  });

  it('downloads media only from WAHA’s own file store, whatever URL the payload claims', async () => {
    const s = setup({ ...working, '/api/files/': () => new Response(new Uint8Array([1, 2, 3])) });
    await s.start();
    const evil = (url: string) => ({
      event: 'message',
      session: 'default',
      payload: {
        id: `m${url}`,
        timestamp: 1,
        from: '1@c.us',
        hasMedia: true,
        media: { url, mimetype: 'audio/ogg; codecs=opus' },
      },
    });
    await s.hook(evil('http://localhost:3000/api/files/true_1_ABC.oga'));
    await s.hook(evil('http://169.254.169.254/latest/meta-data'));
    const [ok, bad] = s.msgs;
    expect(ok!.media!.kind).toBe('voice');
    expect([...(await ok!.media!.download())]).toEqual([1, 2, 3]);
    const fetched = s.calls.filter((c) => c.url.startsWith('/api/files/'));
    expect(fetched).toHaveLength(1);
    expect((fetched[0]!.init!.headers as Record<string, string>)['x-api-key']).toBe('api-key');
    await expect(bad!.media!.download()).rejects.toThrow(/unexpected media location/);
  });

  it('sends text and files through the API with the key, and reads the message id', async () => {
    const s = setup({
      ...working,
      '/api/sendText': () => json({ id: 'true_c_1' }),
      '/api/sendFile': () => json({ id: { _serialized: 'true_c_2' } }),
    });
    await s.start();
    expect(await s.t.sendText('1@c.us', 'hi', { replyToId: 'q1' })).toEqual({ id: 'true_c_1' });
    expect(JSON.parse(String(s.calls.find((c) => c.url === '/api/sendText')!.init!.body))).toEqual({
      session: 'default',
      chatId: '1@c.us',
      text: 'hi',
      reply_to: 'q1',
    });
    const r = await s.t.sendFile(
      '1@c.us',
      { data: new Uint8Array([65]), mimetype: 'text/plain', filename: 'a.txt' },
      { caption: 'c' },
    );
    expect(r).toEqual({ id: 'true_c_2' });
    expect(
      JSON.parse(String(s.calls.find((c) => c.url === '/api/sendFile')!.init!.body)).file,
    ).toEqual({ mimetype: 'text/plain', filename: 'a.txt', data: 'QQ==' });
  });

  it('a failed send surfaces as an error (so the outbox retries) without leaking the response body', async () => {
    const s = setup({
      ...working,
      '/api/sendText': () => new Response('secret message echo', { status: 500 }),
    });
    await s.start();
    await expect(s.t.sendText('1@c.us', 'hi')).rejects.toThrow(/HTTP 500$/);
  });

  it('keeps the session alive: creates, starts, restarts, and reports QR and logout states', async () => {
    let status = 404;
    let body: object = {};
    const s = setup({
      '/api/sessions/default/start': () => json({}),
      '/api/sessions/default/restart': () => json({}),
      '/api/sessions/default': () =>
        status === 404 ? new Response('', { status: 404 }) : json(body),
      '/api/sessions': () => json({}),
      '/api/default/auth/qr': () => json({ value: 'QR-PAYLOAD' }),
    });
    await s.start();
    expect(s.calls.some((c) => c.url === '/api/sessions' && c.init?.method === 'POST')).toBe(true);
    status = 200;
    body = { status: 'SCAN_QR_CODE' };
    await s.t.poll();
    expect(s.t.link()).toMatchObject({ state: 'qr', qr: 'QR-PAYLOAD' });
    body = { status: 'STOPPED' };
    await s.t.poll();
    expect(s.calls.some((c) => c.url === '/api/sessions/default/start')).toBe(true);
    body = { status: 'FAILED', engine: { state: 'LoggedOut' } };
    await s.t.poll();
    expect(s.t.link().state).toBe('logged_out');
    body = { status: 'FAILED' };
    await s.t.poll();
    expect(s.calls.some((c) => c.url === '/api/sessions/default/restart')).toBe(true);
    body = { status: 'WORKING', me: { id: '923001234567@c.us' } };
    await s.t.poll();
    expect(s.t.link()).toMatchObject({ state: 'ready', selfIds: ['923001234567@c.us'] });
  });

  it('reports an unreachable WAHA as a failed link, not a crash', async () => {
    const t = new WahaTransport({
      baseUrl: 'http://waha:3000',
      apiKey: 'k',
      hmacKey: KEY,
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    await t.start({ onMessage: async () => {}, onLink: () => {} });
    await t.stop();
    expect(t.link()).toMatchObject({ state: 'failed' });
    expect(t.link().detail).toMatch(/unreachable/);
  });
});
