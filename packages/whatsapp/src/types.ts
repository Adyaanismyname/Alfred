/**
 * The seam between Alfred and a WhatsApp connection. Everything provider-specific (WAHA, Baileys) lives behind
 * WhatsAppTransport; nothing above it knows which one is in use, and the agent harness never sees it at all.
 */

export type MediaKind = 'voice' | 'audio' | 'image' | 'document' | 'video' | 'sticker';

export interface InboundMedia {
  kind: MediaKind;
  mimetype: string;
  filename?: string;
  /** Size in bytes if the provider says; checked again after download. */
  size?: number;
  download(): Promise<Uint8Array>;
}

export interface InboundMessage {
  /** Provider message id, stable across redeliveries. The dedupe key. */
  id: string;
  /** Every identifier the conversation is known by (phone JID, LID, ...). All are checked against the allowlist. */
  chatIds: string[];
  /** The id replies should be sent to. */
  replyTo: string;
  isGroup: boolean;
  /** status@broadcast, newsletters, broadcast lists. */
  isBroadcast: boolean;
  fromMe: boolean;
  /** Sent through the provider's API (by Alfred itself) rather than typed by a human. */
  viaApi?: boolean;
  timestampMs: number;
  text?: string;
  media?: InboundMedia;
  quoted?: { id?: string; text?: string };
}

export type LinkState = 'connecting' | 'qr' | 'ready' | 'logged_out' | 'failed' | 'stopped';

export interface LinkInfo {
  state: LinkState;
  /** Raw QR payload to render as a QR code (only while state = qr). */
  qr?: string;
  detail?: string;
  /** Own account ids once linked (needed to recognise the self-chat). */
  selfIds?: string[];
}

/** What WhatsApp later reported about a message it had accepted (where the provider passes receipts on). */
export type Receipt = 'delivered' | 'read' | 'failed';

export interface TransportHandlers {
  onMessage(m: InboundMessage): Promise<void>;
  onLink(info: LinkInfo): void;
  onReceipt?(providerMessageId: string, receipt: Receipt): Promise<void>;
}

export interface OutFile {
  data: Uint8Array;
  mimetype: string;
  filename: string;
}

export interface WhatsAppTransport {
  readonly name: 'waha' | 'baileys' | 'fake';
  /** Begin (and keep alive, reconnecting on its own) the connection. Must not throw for transient failures. */
  start(h: TransportHandlers): Promise<void>;
  stop(): Promise<void>;
  link(): LinkInfo;
  /** Default address of the owner's chat for this provider. */
  defaultChatId(ownerPhone: string): string;
  sendText(chatId: string, text: string, o?: { replyToId?: string }): Promise<{ id?: string }>;
  sendFile(
    chatId: string,
    file: OutFile,
    o?: { caption?: string; asVoice?: boolean },
  ): Promise<{ id?: string }>;
  setTyping?(chatId: string, on: boolean): Promise<void>;
  markRead?(chatId: string, messageIds: string[]): Promise<void>;
}

export interface Clock {
  now(): Date;
}
