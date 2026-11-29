import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Logger } from '@alfred/observability';
import type {
  InboundMedia,
  InboundMessage,
  LinkInfo,
  MediaKind,
  OutFile,
  TransportHandlers,
  WhatsAppTransport,
} from '../types.js';

export interface WahaOptions {
  /** Where WAHA's HTTP API is reachable from here, e.g. http://waha:3000 (a private network address). */
  baseUrl: string;
  apiKey: string;
  session?: string;
  /** Shared secret WAHA signs webhooks with (WHATSAPP_HOOK_HMAC_KEY). Required: unsigned webhooks are refused. */
  hmacKey: string;
  /** While the session is not working yet (QR shown, starting, failed): re-check this often. Default 10 s. */
  retryMs?: number;
  fetch?: typeof fetch;
  log?: Logger;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const kindOf = (mime: string): MediaKind => {
  const m = mime.toLowerCase();
  if (m.startsWith('audio/')) return 'voice';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  return 'document';
};

/**
 * WAHA (https://waha.devlike.pro) running the GOWS engine, as a separate container. WAHA owns the WhatsApp
 * connection and its persistent session; Alfred talks to it over a private HTTP API and receives webhooks
 * authenticated with an HMAC. WAHA is an unofficial integration too: see docs/WHATSAPP.md.
 */
export class WahaTransport implements WhatsAppTransport {
  readonly name = 'waha' as const;
  private info: LinkInfo = { state: 'connecting' };
  private h?: TransportHandlers;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly f: typeof fetch;
  private readonly session: string;
  private readonly base: string;
  private readonly lidCache = new Map<string, string | null>();
  private restartAt = 0;

  constructor(private readonly o: WahaOptions) {
    if (!o.hmacKey || o.hmacKey.length < 16)
      throw new Error('WAHA webhook HMAC key must be at least 16 characters');
    this.f = o.fetch ?? fetch;
    this.session = o.session ?? 'default';
    this.base = o.baseUrl.replace(/\/$/, '');
  }

  async start(h: TransportHandlers): Promise<void> {
    this.h = h;
    await this.poll();
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
  link() {
    return this.info;
  }
  defaultChatId(phone: string) {
    return `${phone.replace(/\D/g, '')}@c.us`;
  }

  private set(info: LinkInfo) {
    if (
      info.state === this.info.state &&
      info.qr === this.info.qr &&
      info.detail === this.info.detail
    )
      return;
    this.info = { selfIds: this.info.selfIds, ...info };
    this.h?.onLink(this.info);
  }

  private async api(
    path: string,
    init: RequestInit & { json?: unknown; timeoutMs?: number } = {},
  ): Promise<Response> {
    const res = await this.f(`${this.base}${path}`, {
      method: init.method ?? (init.json !== undefined ? 'POST' : 'GET'),
      headers: {
        'x-api-key': this.o.apiKey,
        accept: 'application/json',
        ...(init.json !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    });
    return res;
  }
  private async must(path: string, json?: unknown, timeoutMs?: number): Promise<Json> {
    const res = await this.api(path, { json, timeoutMs });
    if (!res.ok) throw new Error(`WAHA ${path.split('?')[0]} failed with HTTP ${res.status}`);
    return (await res.json().catch(() => ({}))) as Json;
  }

  /**
   * Checks the session and keeps it running. No polling once it works: WAHA's `session.status` webhook and a failed
   * send trigger the next check. Until it works (QR rotating, starting, restarting) it re-checks every `retryMs`.
   */
  async poll(): Promise<void> {
    await this.check();
    clearTimeout(this.timer);
    if (this.stopped || this.info.state === 'ready') return;
    this.timer = setTimeout(() => void this.poll(), this.o.retryMs ?? 10_000);
    this.timer.unref?.();
  }

  /** A send failed: the session may have died without a webhook (WAHA itself down), so look. */
  private async send(path: string, json: unknown, timeoutMs?: number): Promise<Json> {
    try {
      return await this.must(path, json, timeoutMs);
    } catch (e) {
      void this.poll();
      throw e;
    }
  }

  /** Creates the session, starts it, restarts it after a failure. */
  private async check(): Promise<void> {
    try {
      const res = await this.api(`/api/sessions/${encodeURIComponent(this.session)}`);
      if (res.status === 404) {
        await this.must('/api/sessions', { name: this.session, start: true });
        return this.set({ state: 'connecting', detail: 'session created' });
      }
      if (!res.ok) return this.set({ state: 'failed', detail: `WAHA returned HTTP ${res.status}` });
      const s = (await res.json()) as Json;
      const me = typeof s.me?.id === 'string' ? [s.me.id as string] : undefined;
      switch (s.status) {
        case 'WORKING':
          if (me) this.info = { ...this.info, selfIds: me };
          return this.set({ state: 'ready', selfIds: me ?? this.info.selfIds });
        case 'SCAN_QR_CODE': {
          const q = await this.api(`/api/${encodeURIComponent(this.session)}/auth/qr?format=raw`);
          const body = q.ok ? ((await q.json().catch(() => ({}))) as Json) : {};
          return this.set({
            state: 'qr',
            qr: typeof body.value === 'string' ? body.value : undefined,
          });
        }
        case 'STOPPED':
          await this.must(`/api/sessions/${encodeURIComponent(this.session)}/start`, {});
          return this.set({ state: 'connecting', detail: 'starting the stopped session' });
        case 'FAILED': {
          const reason = String(s.engine?.state ?? s.reason ?? '');
          if (/loggedout/i.test(reason))
            return this.set({
              state: 'logged_out',
              detail: 'logged out from the phone; scan the QR code again',
            });
          // Anything else (network, stream replaced...) is retried, no more than once a minute.
          if (Date.now() - this.restartAt > 60_000) {
            this.restartAt = Date.now();
            await this.must(`/api/sessions/${encodeURIComponent(this.session)}/restart`, {});
          }
          return this.set({ state: 'failed', detail: 'session failed; restarting' });
        }
        default:
          return this.set({ state: 'connecting', detail: String(s.status ?? '') });
      }
    } catch (e) {
      this.set({
        state: 'failed',
        detail: `WAHA unreachable: ${e instanceof Error ? e.message : 'error'}`,
      });
    }
  }

  // ---- inbound

  /**
   * Handle one webhook delivery. `raw` MUST be the exact request body bytes: the signature covers them, and
   * re-serialising parsed JSON would not reproduce them. Returns the HTTP status to answer with.
   */
  async handleWebhook(
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<number> {
    const sig = String(headers['x-webhook-hmac'] ?? '');
    const want = createHmac('sha512', this.o.hmacKey).update(raw).digest('hex');
    const a = Buffer.from(sig.toLowerCase());
    const b = Buffer.from(want);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return 401;
    let evt: Json;
    try {
      evt = JSON.parse(raw.toString('utf8')) as Json;
    } catch {
      return 400;
    }
    if (evt.session && evt.session !== this.session) return 200;
    try {
      if (evt.event === 'session.status') await this.onStatus(evt);
      else if (evt.event === 'message.ack') await this.onAck(evt.payload as Json | undefined);
      else if (evt.event === 'message' || evt.event === 'message.any') {
        const m = await this.toInbound(evt.payload as Json);
        if (m) await this.h?.onMessage(m);
      }
    } catch (e) {
      this.o.log?.error(
        { err: e instanceof Error ? e.message : String(e) },
        'waha webhook handling failed',
      );
      return 500; // WAHA retries; the inbox dedupes
    }
    return 200;
  }

  /** WhatsApp's receipts for messages Alfred sent: -1 error, 1 server, 2 device, 3 read, 4 played. */
  private async onAck(p: Json | undefined) {
    if (!p || typeof p.id !== 'string' || p.fromMe === false) return;
    const ack = Number(p.ack);
    const r = ack === -1 ? 'failed' : ack === 2 ? 'delivered' : ack >= 3 ? 'read' : null;
    if (r) await this.h?.onReceipt?.(p.id, r);
  }

  private async onStatus(evt: Json) {
    const st = evt.payload?.status;
    if (st === 'WORKING' || st === 'SCAN_QR_CODE' || st === 'FAILED' || st === 'STOPPED')
      await this.poll();
  }

  private async resolveLid(lid: string): Promise<string | null> {
    if (this.lidCache.has(lid)) return this.lidCache.get(lid)!;
    let pn: string | null = null;
    for (const key of [lid, lid.replace(/@lid$/, '')]) {
      const res = await this.api(
        `/api/${encodeURIComponent(this.session)}/lids/${encodeURIComponent(key)}`,
      ).catch(() => undefined);
      if (res?.ok) {
        const body = JSON.stringify(await res.json().catch(() => ({})));
        pn = body.match(/(\d{6,15})@c\.us/)?.[0] ?? null;
        if (pn) break;
      }
    }
    this.lidCache.set(lid, pn);
    return pn;
  }

  private async toInbound(p: Json | undefined): Promise<InboundMessage | null> {
    if (!p || typeof p.id !== 'string') return null;
    const fromMe = Boolean(p.fromMe);
    const chat = String(fromMe ? (p.to ?? p.from ?? '') : (p.from ?? ''));
    if (!chat) return null;
    const chatIds = [chat];
    if (chat.endsWith('@lid')) {
      const pn = await this.resolveLid(chat);
      if (pn) chatIds.push(pn);
    }
    const ts = Number(p.timestamp ?? 0);
    let media: InboundMedia | undefined;
    if (p.hasMedia) {
      const mime = String(p.media?.mimetype ?? 'application/octet-stream');
      const url = typeof p.media?.url === 'string' ? p.media.url : undefined;
      media = {
        kind: kindOf(mime),
        mimetype: mime,
        filename: typeof p.media?.filename === 'string' ? p.media.filename : undefined,
        download: () => this.downloadFile(url),
      };
    }
    return {
      id: p.id,
      chatIds,
      replyTo: chat,
      isGroup: chat.endsWith('@g.us'),
      isBroadcast: /(@broadcast|@newsletter)$/.test(chat),
      fromMe,
      viaApi: p.source === 'api',
      timestampMs: ts < 1e12 ? ts * 1000 : ts,
      text: typeof p.body === 'string' ? p.body : undefined,
      media,
      quoted: p.replyTo
        ? {
            id: typeof p.replyTo.id === 'string' ? p.replyTo.id : undefined,
            text: typeof p.replyTo.body === 'string' ? p.replyTo.body : undefined,
          }
        : undefined,
    };
  }

  /** Only WAHA's own file store is ever fetched, whatever URL the webhook claims. */
  private async downloadFile(url: string | undefined): Promise<Uint8Array> {
    if (!url) throw new Error('media was not downloaded by WAHA');
    const u = new URL(url, this.base);
    if (!u.pathname.startsWith('/api/files/')) throw new Error('unexpected media location');
    const res = await this.api(u.pathname + u.search);
    if (!res.ok) throw new Error(`media download failed with HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  // ---- outbound

  private idOf(j: Json): string | undefined {
    const id = j.id?._serialized ?? j.id ?? j._data?.id?._serialized ?? j.key?.id;
    return typeof id === 'string' ? id : undefined;
  }

  async sendText(chatId: string, text: string, o?: { replyToId?: string }) {
    const j = await this.send('/api/sendText', {
      session: this.session,
      chatId,
      text,
      ...(o?.replyToId ? { reply_to: o.replyToId } : {}),
    });
    return { id: this.idOf(j) };
  }

  async sendFile(chatId: string, file: OutFile, o?: { caption?: string; asVoice?: boolean }) {
    const data = Buffer.from(file.data).toString('base64');
    if (o?.asVoice) {
      try {
        const j = await this.send('/api/sendVoice', {
          session: this.session,
          chatId,
          file: { mimetype: file.mimetype, data },
          convert: true,
        });
        return { id: this.idOf(j) };
      } catch {
        /* falls back to a plain audio file */
      }
    }
    // Base64 in the body over the private network: WAHA needs no URL it could fetch, and nothing is published.
    // A large upload takes WAHA longer than a text. Stays under the outbox's 120 s crashed-send window.
    const j = await this.send(
      '/api/sendFile',
      {
        session: this.session,
        chatId,
        caption: o?.caption,
        file: { mimetype: file.mimetype, filename: file.filename, data },
      },
      Math.min(115_000, 60_000 + Math.ceil(file.data.byteLength / 1048576) * 2_000),
    );
    return { id: this.idOf(j) };
  }

  async setTyping(chatId: string, on: boolean) {
    await this.api(on ? '/api/startTyping' : '/api/stopTyping', {
      json: { session: this.session, chatId },
    });
  }
  async markRead(chatId: string, messageIds: string[]) {
    await this.api('/api/sendSeen', { json: { session: this.session, chatId, messageIds } });
  }
}
