import type { PrismaClient } from '@alfred/database';
import type { CredentialCipher } from '@alfred/integrations';
import type { Logger } from '@alfred/observability';
import type {
  InboundMedia,
  InboundMessage,
  LinkInfo,
  OutFile,
  TransportHandlers,
  WhatsAppTransport,
} from '../types.js';

/**
 * OPTIONAL, UNOFFICIAL, DISABLED BY DEFAULT. Baileys reverse-engineers the WhatsApp Web protocol. It is not installed
 * with Alfred: you add it yourself, after reading docs/WHATSAPP.md, with
 *   pnpm --filter @alfred/whatsapp add --save-exact @whiskeysockets/baileys@<version>
 * and enable it with WHATSAPP_PROVIDER=baileys plus WHATSAPP_ACCEPT_UNOFFICIAL_RISK=yes.
 * It is imported dynamically, so nothing here loads (or needs to compile against it) unless you opt in.
 * Written against the 7.0.0-rc14 type definitions; NOT exercised against live WhatsApp servers by the test suite.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
type Baileys = any;
const CHANNEL = 'whatsapp-baileys';

const silentLogger: any = {
  level: 'silent',
  child: () => silentLogger,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** Baileys credentials and Signal keys, sealed with AES-256-GCM in Postgres instead of plaintext files on disk. */
export async function sealedAuthState(prisma: PrismaClient, cipher: CredentialCipher, B: Baileys) {
  const aad = (key: string) => `${CHANNEL}:${key}`;
  const read = async (key: string): Promise<any> => {
    const row = await prisma.channelSession.findUnique({
      where: { channel_key: { channel: CHANNEL, key } },
    });
    return row
      ? JSON.parse(cipher.openFromString(row.value, aad(key)), B.BufferJSON.reviver)
      : null;
  };
  const write = async (key: string, value: unknown) => {
    const sealed = cipher.sealToString(JSON.stringify(value, B.BufferJSON.replacer), aad(key));
    await prisma.channelSession.upsert({
      where: { channel_key: { channel: CHANNEL, key } },
      create: { channel: CHANNEL, key, value: sealed },
      update: { value: sealed },
    });
  };
  const remove = (key: string) =>
    prisma.channelSession.deleteMany({ where: { channel: CHANNEL, key } }).then(() => undefined);

  const creds = (await read('creds')) ?? B.initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          const out: Record<string, unknown> = {};
          for (const id of ids) {
            let v = await read(`${type}-${id}`);
            if (type === 'app-state-sync-key' && v)
              v = B.proto.Message.AppStateSyncKeyData.fromObject(v);
            if (v) out[id] = v;
          }
          return out;
        },
        set: async (data: Record<string, Record<string, unknown>>) => {
          for (const [type, ids] of Object.entries(data))
            for (const [id, value] of Object.entries(ids))
              await (value ? write(`${type}-${id}`, value) : remove(`${type}-${id}`));
        },
      },
    },
    saveCreds: () => write('creds', creds),
    /** Forget the linked device (after a logout) so the next start shows a fresh QR code. */
    clear: () =>
      prisma.channelSession.deleteMany({ where: { channel: CHANNEL } }).then(() => undefined),
  };
}

export interface BaileysOptions {
  prisma: PrismaClient;
  cipher: CredentialCipher;
  /** WhatsApp Web version triple, e.g. [2, 3000, 1023223821]. Unset = the library's bundled default. */
  version?: [number, number, number];
  log?: Logger;
  /** Overridable for tests. */
  load?: () => Promise<Baileys>;
}

export class BaileysTransport implements WhatsAppTransport {
  readonly name = 'baileys' as const;
  private info: LinkInfo = { state: 'connecting' };
  private h?: TransportHandlers;
  private B?: Baileys;
  private sock?: any;
  private stopped = false;
  private attempt = 0;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(private readonly o: BaileysOptions) {}

  private set(info: LinkInfo) {
    this.info = { selfIds: this.info.selfIds, ...info };
    this.h?.onLink(this.info);
  }
  link() {
    return this.info;
  }
  defaultChatId(phone: string) {
    return `${phone.replace(/\D/g, '')}@s.whatsapp.net`;
  }

  async start(h: TransportHandlers): Promise<void> {
    this.h = h;
    const spec = '@whiskeysockets/baileys';
    try {
      this.B = await (this.o.load ? this.o.load() : import(spec));
    } catch {
      this.set({ state: 'failed', detail: 'Baileys is not installed. See docs/WHATSAPP.md.' });
      throw new Error('Baileys is not installed (see docs/WHATSAPP.md for the opt-in steps)');
    }
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const B = this.B;
    const makeSocket = B.default ?? B.makeWASocket;
    const auth = await sealedAuthState(this.o.prisma, this.o.cipher, B);
    const sock = makeSocket({
      auth: {
        creds: auth.state.creds,
        keys: B.makeCacheableSignalKeyStore(auth.state.keys, silentLogger),
      },
      browser: ['Alfred', 'Chrome', '1.0'],
      logger: silentLogger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async () => undefined,
      ...(this.o.version ? { version: this.o.version } : {}),
    });
    this.sock = sock;
    sock.ev.on('creds.update', () => void auth.saveCreds());
    sock.ev.on('connection.update', (u: any) => {
      if (u.qr) this.set({ state: 'qr', qr: u.qr });
      if (u.connection === 'open') {
        this.attempt = 0;
        const me = [sock.user?.id, sock.user?.lid].filter(
          (x): x is string => typeof x === 'string',
        );
        this.info = { ...this.info, selfIds: me };
        this.set({ state: 'ready', selfIds: me });
      } else if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        if (code === B.DisconnectReason.loggedOut) {
          void auth.clear();
          this.set({
            state: 'logged_out',
            detail: 'logged out from the phone; a new QR code is needed',
          });
          this.scheduleReconnect(0); // starts a fresh, unlinked session that produces a QR
          return;
        }
        this.set({
          state: 'connecting',
          detail: `connection closed (${code ?? 'unknown'}); reconnecting`,
        });
        this.scheduleReconnect(Math.min(60_000, 2_000 * 2 ** this.attempt++));
      }
    });
    sock.ev.on('messages.upsert', (ev: any) => {
      if (ev.type !== 'notify') return; // history sync and appended messages are never commands
      for (const m of ev.messages ?? []) {
        const inbound = this.toInbound(m);
        if (inbound)
          void this.h
            ?.onMessage(inbound)
            .catch((e) => this.o.log?.error({ err: String(e) }, 'inbound failed'));
      }
    });
  }

  private scheduleReconnect(ms: number) {
    if (this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      try {
        this.sock?.end?.(undefined);
      } catch {
        /* already closed */
      }
      this.connect().catch((e) => {
        this.o.log?.error({ err: String(e) }, 'baileys reconnect failed');
        this.scheduleReconnect(30_000);
      });
    }, ms);
    this.reconnectTimer.unref?.();
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.sock?.end?.(undefined);
    } catch {
      /* ignore */
    }
  }

  private toInbound(m: any): InboundMessage | null {
    const key = m.key;
    if (!key?.id || !key.remoteJid || !m.message) return null;
    let msg = m.message;
    for (const w of [
      'ephemeralMessage',
      'viewOnceMessage',
      'viewOnceMessageV2',
      'documentWithCaptionMessage',
    ])
      if (msg[w]?.message) msg = msg[w].message;
    const text: string | undefined =
      msg.conversation ??
      msg.extendedTextMessage?.text ??
      msg.imageMessage?.caption ??
      msg.documentMessage?.caption ??
      msg.videoMessage?.caption;
    let media: InboundMedia | undefined;
    const pick: Array<[string, InboundMedia['kind']]> = [
      ['audioMessage', 'voice'],
      ['imageMessage', 'image'],
      ['documentMessage', 'document'],
      ['videoMessage', 'video'],
      ['stickerMessage', 'sticker'],
    ];
    for (const [field, kind] of pick)
      if (msg[field]) {
        media = {
          kind,
          mimetype: String(msg[field].mimetype ?? 'application/octet-stream'),
          filename: msg[field].fileName,
          size: Number(msg[field].fileLength ?? 0) || undefined,
          download: async () => new Uint8Array(await this.B.downloadMediaMessage(m, 'buffer', {})),
        };
        break;
      }
    const ctx = msg.extendedTextMessage?.contextInfo;
    const chatIds = [key.remoteJid, key.remoteJidAlt].filter(
      (x: unknown): x is string => typeof x === 'string',
    );
    return {
      id: key.id,
      chatIds,
      replyTo: key.remoteJid,
      isGroup: key.remoteJid.endsWith('@g.us'),
      isBroadcast: /(@broadcast|@newsletter)$/.test(key.remoteJid),
      fromMe: Boolean(key.fromMe),
      timestampMs: Number(m.messageTimestamp ?? 0) * 1000,
      text,
      media,
      quoted: ctx?.stanzaId
        ? {
            id: ctx.stanzaId,
            text: ctx.quotedMessage?.conversation ?? ctx.quotedMessage?.extendedTextMessage?.text,
          }
        : undefined,
    };
  }

  async sendText(chatId: string, text: string) {
    const r = await this.sock.sendMessage(chatId, { text });
    return { id: r?.key?.id as string | undefined };
  }
  async sendFile(chatId: string, file: OutFile, o?: { caption?: string; asVoice?: boolean }) {
    const data = Buffer.from(file.data);
    const content = o?.asVoice
      ? { audio: data, mimetype: file.mimetype, ptt: /ogg/.test(file.mimetype) }
      : { document: data, mimetype: file.mimetype, fileName: file.filename, caption: o?.caption };
    const r = await this.sock.sendMessage(chatId, content);
    return { id: r?.key?.id as string | undefined };
  }
  async setTyping(chatId: string, on: boolean) {
    await this.sock?.sendPresenceUpdate?.(on ? 'composing' : 'paused', chatId);
  }
  async markRead(chatId: string, ids: string[]) {
    await this.sock?.readMessages?.(ids.map((id) => ({ remoteJid: chatId, id, fromMe: false })));
  }
}
