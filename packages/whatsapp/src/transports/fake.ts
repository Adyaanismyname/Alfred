import type {
  InboundMessage,
  LinkInfo,
  OutFile,
  TransportHandlers,
  WhatsAppTransport,
} from '../types.js';

/** In-memory transport for tests and offline demos. Not a mock of WhatsApp's behaviour, only of the seam. */
export class FakeTransport implements WhatsAppTransport {
  readonly name = 'fake' as const;
  info: LinkInfo = { state: 'ready', selfIds: [] };
  sent: Array<{
    chatId: string;
    text?: string;
    file?: OutFile;
    asVoice?: boolean;
    replyToId?: string;
    id: string;
  }> = [];
  typing: boolean[] = [];
  failNext = 0;
  private h?: TransportHandlers;
  private n = 0;

  async start(h: TransportHandlers) {
    this.h = h;
    h.onLink(this.info);
  }
  async stop() {}
  link() {
    return this.info;
  }
  defaultChatId(phone: string) {
    return `${phone.replace(/\D/g, '')}@c.us`;
  }
  setState(state: LinkInfo['state']) {
    this.info = { ...this.info, state };
    this.h?.onLink(this.info);
  }
  async emit(m: InboundMessage) {
    await this.h!.onMessage(m);
  }
  private maybeFail() {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('simulated send failure');
    }
  }
  async sendText(chatId: string, text: string, o?: { replyToId?: string }) {
    this.maybeFail();
    const id = `out-${++this.n}`;
    this.sent.push({ chatId, text, replyToId: o?.replyToId, id });
    return { id };
  }
  async sendFile(chatId: string, file: OutFile, o?: { caption?: string; asVoice?: boolean }) {
    this.maybeFail();
    const id = `out-${++this.n}`;
    this.sent.push({ chatId, file, text: o?.caption, asVoice: o?.asVoice, id });
    return { id };
  }
  async setTyping(_c: string, on: boolean) {
    this.typing.push(on);
  }
}
