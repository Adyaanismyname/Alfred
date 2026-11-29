import {
  earliest,
  wakeable,
  type ChannelOutbound,
  type PrismaClient,
  type Wakeable,
} from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { splitMessage, toChatText } from './chunk.js';
import type { GroqMedia } from './media/groq.js';
import type { Receipt, WhatsAppTransport } from './types.js';

/** Ids of messages Alfred itself sent, so an echo of them is never mistaken for the owner writing. */
export class SentIds {
  private readonly ids = new Set<string>();
  constructor(private readonly max = 1000) {}
  add(id: string | undefined) {
    if (!id) return;
    this.ids.add(id);
    if (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value!);
  }
  has(id: string) {
    return this.ids.has(id);
  }
}

export interface OutboxOptions {
  /** Pause between two sends: minGapMs plus up to jitterMs. Bursts are what WhatsApp's abuse systems notice. */
  minGapMs?: number;
  jitterMs?: number;
  perMinute?: number;
  maxAttempts?: number;
  chunkChars?: number;
  /** Longest text that is also spoken when a voice reply is wanted. */
  voiceMaxChars?: number;
}

export interface OutboxDeps {
  prisma: PrismaClient;
  transport: WhatsAppTransport;
  /** Where the owner's chat is. */
  chatId: () => Promise<string>;
  sentIds: SentIds;
  media?: GroqMedia;
  log?: Logger;
  /** A message was given up on after repeated failures. */
  onGiveUp?: (row: ChannelOutbound) => void;
  now?: () => Date;
  random?: () => number;
}

export interface EnqueueOptions {
  kind: string;
  refType?: string;
  refId?: string;
  replyToId?: string;
  asVoice?: boolean;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/**
 * Durable, ordered, paced delivery. Nothing is sent inline: callers enqueue (idempotently, by key) and this
 * drains the queue whenever the link is up, so messages survive restarts and reconnects. Delivery is
 * at-least-once: a crash between the provider accepting a message and us recording it can send it twice.
 */
export class Outbox {
  private w: Wakeable | undefined;
  private lastSendAt = 0;
  private readonly now: () => Date;
  constructor(
    private readonly d: OutboxDeps,
    private readonly o: OutboxOptions = {},
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async enqueueText(key: string, text: string, e: EnqueueOptions): Promise<number> {
    const parts = splitMessage(toChatText(text), this.o.chunkChars ?? 3000);
    if (parts.length === 0) return 0;
    const base = this.now().getTime();
    const r = await this.d.prisma.channelOutbound.createMany({
      data: parts.map((p, i) => ({
        dedupeKey: parts.length === 1 ? key : `${key}#${i + 1}`,
        kind: e.kind,
        refType: e.refType,
        refId: e.refId,
        text: p,
        // only the first chunk quotes the message being answered; only short single messages are spoken
        replyToId: i === 0 ? e.replyToId : undefined,
        asVoice: Boolean(e.asVoice) && parts.length === 1,
        createdAt: new Date(base + i),
      })),
      skipDuplicates: true,
    });
    if (r.count) this.kick();
    return r.count;
  }

  async enqueueFile(
    key: string,
    attachmentId: string,
    caption: string | undefined,
    e: EnqueueOptions,
  ) {
    const r = await this.d.prisma.channelOutbound.createMany({
      data: [
        {
          dedupeKey: key,
          kind: e.kind,
          refType: e.refType,
          refId: e.refId,
          attachmentId,
          text: caption,
        },
      ],
      skipDuplicates: true,
    });
    if (r.count) this.kick();
    return r.count;
  }

  /** Drain now: something was enqueued (here, or by another process via NOTIFY) or the link came back. */
  kick() {
    this.w?.wake();
  }

  /**
   * When sending can next make progress: the pacing gap or per-minute budget ends, a failed message's backoff ends,
   * or a send cut off by a crash may be retried. null = nothing to send.
   */
  async nextDueAt(): Promise<Date | null> {
    const p = this.d.prisma.channelOutbound;
    const [head, sending] = await Promise.all([
      p.findFirst({ where: { status: 'PENDING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      p.findFirst({ where: { status: 'SENDING' }, orderBy: { availableAt: 'asc' } }),
    ]);
    const crashed = sending ? new Date(sending.availableAt.getTime() + 120_001) : null;
    if (!head) return crashed;
    const perMinute = this.o.perMinute ?? 20;
    const budget = await p.findFirst({
      where: { status: 'SENT', sentAt: { gt: new Date(this.now().getTime() - 60_000) } },
      orderBy: { sentAt: 'desc' },
      skip: perMinute - 1,
    });
    const ready = Math.max(
      head.availableAt.getTime(),
      this.lastSendAt + (this.o.minGapMs ?? 1000),
      budget?.sentAt ? budget.sentAt.getTime() + 60_000 : 0,
    );
    return earliest(new Date(ready), crashed);
  }

  /** Send at most one message. */
  async tick(): Promise<'sent' | 'idle' | 'waiting' | 'blocked' | 'failed'> {
    if (this.d.transport.link().state !== 'ready') return 'blocked';
    const now = this.now();
    // A send that was in flight when the process died: put it back (at-least-once).
    await this.d.prisma.channelOutbound.updateMany({
      where: { status: 'SENDING', availableAt: { lt: new Date(now.getTime() - 120_000) } },
      data: { status: 'PENDING' },
    });
    if (now.getTime() - this.lastSendAt < (this.o.minGapMs ?? 1000)) return 'waiting';
    const recent = await this.d.prisma.channelOutbound.count({
      where: { status: 'SENT', sentAt: { gt: new Date(now.getTime() - 60_000) } },
    });
    if (recent >= (this.o.perMinute ?? 20)) return 'waiting';

    // Strict order: a failing message holds the queue until it succeeds or is given up on.
    const row = await this.d.prisma.channelOutbound.findFirst({
      where: { status: 'PENDING' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!row) return 'idle';
    if (row.availableAt > now) return 'waiting';
    const claimed = await this.d.prisma.channelOutbound.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { status: 'SENDING', availableAt: now },
    });
    if (claimed.count !== 1) return 'idle';

    this.lastSendAt =
      now.getTime() + Math.floor((this.d.random ?? Math.random)() * (this.o.jitterMs ?? 500));
    try {
      const chat = await this.d.chatId();
      const sent = await this.deliver(row, chat);
      this.d.sentIds.add(sent.id);
      await this.d.prisma.channelOutbound.update({
        where: { id: row.id },
        data: { status: 'SENT', providerMessageId: sent.id, sentAt: this.now(), lastError: null },
      });
      return 'sent';
    } catch (e) {
      const attempts = row.attempts + 1;
      const giveUp = attempts >= (this.o.maxAttempts ?? 8);
      const updated = await this.d.prisma.channelOutbound.update({
        where: { id: row.id },
        data: {
          status: giveUp ? 'FAILED' : 'PENDING',
          attempts,
          lastError: clip(e instanceof Error ? e.message : String(e), 300),
          availableAt: new Date(this.now().getTime() + Math.min(600_000, 5_000 * 2 ** attempts)),
        },
      });
      this.d.log?.warn(
        { id: row.id, attempts, giveUp, err: updated.lastError },
        'whatsapp send failed',
      );
      if (giveUp) {
        this.d.onGiveUp?.(updated);
        if (updated.attachmentId && !updated.recipient)
          await this.fileFailed(updated.id, updated.attachmentId, updated.lastError ?? 'error');
      }
      return 'failed';
    }
  }

  /**
   * A receipt for a message WhatsApp had accepted: delivered/read are recorded apart from SENT (acceptance), and
   * never downgraded. Provider ids differ in form (`true_<chat>_<id>` vs `<id>`), so both are matched.
   */
  async recordReceipt(providerMessageId: string, receipt: Receipt): Promise<void> {
    const short = providerMessageId.split('_').pop()!;
    const ours = {
      status: 'SENT' as const,
      OR: [
        { providerMessageId },
        { providerMessageId: short },
        { providerMessageId: { endsWith: `_${short}` } },
      ],
    };
    const p = this.d.prisma.channelOutbound;
    if (receipt === 'failed') {
      const rows = await p.findMany({
        where: { ...ours, delivery: null },
        select: { id: true, attachmentId: true, recipient: true },
      });
      if (!rows.length) return;
      await p.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { delivery: 'failed' },
      });
      for (const r of rows)
        if (r.attachmentId && !r.recipient)
          await this.fileFailed(
            r.id,
            r.attachmentId,
            'WhatsApp reported that it was not delivered',
          );
      return;
    }
    await p.updateMany({
      where: { ...ours, deliveredAt: null },
      data: { deliveredAt: this.now() },
    });
    const below = receipt === 'read' ? ['failed', 'delivered'] : ['failed'];
    await p.updateMany({
      where: { AND: [ours, { OR: [{ delivery: null }, { delivery: { in: below } }] }] },
      data: { delivery: receipt },
    });
  }

  /** The owner asked for a file and it did not arrive: say so in the chat (once per send), never stay silent. */
  private async fileFailed(rowId: string, attachmentId: string, why: string) {
    const a = await this.d.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { filename: true },
    });
    await this.enqueueText(
      `filefail:${rowId}`,
      `I couldn't send ${a?.filename ?? 'a file'} on WhatsApp (${clip(why, 150)}).`,
      { kind: 'notification', refType: 'outbound', refId: rowId },
    );
  }

  private async deliver(row: ChannelOutbound, ownerChat: string): Promise<{ id?: string }> {
    // A message for a third party goes to that number; everything else goes to the owner.
    const chat = row.recipient ? this.d.transport.defaultChatId(row.recipient) : ownerChat;
    const t = this.d.transport;
    if (row.attachmentId) {
      const a = await this.d.prisma.attachment.findUniqueOrThrow({
        where: { id: row.attachmentId },
      });
      return t.sendFile(
        chat,
        { data: new Uint8Array(a.data), mimetype: a.mimeType, filename: a.filename },
        { caption: row.text ?? undefined },
      );
    }
    const text = row.text ?? '';
    if (row.asVoice && this.d.media?.canSpeak && text.length <= (this.o.voiceMaxChars ?? 600)) {
      try {
        const wav = await this.d.media.synthesize(text);
        return await t.sendFile(
          chat,
          { data: wav, mimetype: 'audio/wav', filename: 'alfred.wav' },
          { asVoice: true },
        );
      } catch (e) {
        this.d.log?.warn(
          { err: e instanceof Error ? e.message : String(e) },
          'voice reply failed; sending text',
        );
      }
    }
    // No typing pause: "typing…" is already on from the moment the run was dispatched (inbox).
    try {
      return await t.sendText(chat, text, { replyToId: row.replyToId ?? undefined });
    } finally {
      void t.setTyping?.(chat, false)?.catch(() => undefined);
    }
  }

  /** No polling: runs on kick() and at nextDueAt only. A down link waits for the link to come back (kick). */
  start() {
    this.w = wakeable(
      async () => {
        for (;;) {
          const r = await this.tick();
          if (r === 'blocked') return null;
          if (r !== 'sent') return this.nextDueAt();
        }
      },
      (e) => this.d.log?.error({ err: String(e) }, 'outbox tick failed'),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
    this.w = undefined;
  }
}
