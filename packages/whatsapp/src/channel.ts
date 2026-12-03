import type { PrismaClient } from '@alfred/database';
import type { NotificationChannel } from '@alfred/integrations';
import type { Logger } from '@alfred/observability';
import type { ApprovalService, RunService } from '@alfred/task-engine';
import { parseAllowlist } from './identity.js';
import { Inbox, type InboxOptions } from './inbox.js';
import type { Media } from './media/groq.js';
import { OwnerChat } from './owner-chat.js';
import { Outbox, SentIds, type OutboxOptions } from './outbox.js';
import { Settler } from './settle.js';
import type { LinkInfo, WhatsAppTransport } from './types.js';

export interface ChannelConfig {
  /** Comma-separated phone numbers / LIDs of the owner. The only identities Alfred talks to. */
  owner: string;
  selfChat?: boolean;
  maxAgeMinutes?: number;
  quietMs?: number;
  maxWaitMs?: number;
  voiceReplies?: 'off' | 'when_voice' | 'always';
  allowVoiceApproval?: boolean;
  /** The owner's timezone, for times in approval requests. */
  timezone?: string;
  /** Log the canonical id of rejected senders (setup aid: find your own LID). Off by default. */
  discovery?: boolean;
  /** Raise an alert if the link stays down this long. */
  alertAfterMs?: number;
  outbox?: OutboxOptions;
}

export interface ChannelDeps {
  prisma: PrismaClient;
  transport: WhatsAppTransport;
  runs: RunService;
  approvals: ApprovalService;
  media?: Media;
  log?: Logger;
  /** Out-of-band alert (the WhatsApp link itself may be what is broken). */
  onAlert?: (message: string) => Promise<void>;
}

const LINK_KEY = 'whatsapp.link';

export class WhatsAppChannel {
  readonly sentIds = new SentIds();
  readonly ownerChat: OwnerChat;
  readonly outbox: Outbox;
  readonly inbox: Inbox;
  readonly settler: Settler;
  private downSince?: number;
  private alerted = false;
  private alertTimer?: NodeJS.Timeout;

  constructor(
    private readonly d: ChannelDeps,
    private readonly cfg: ChannelConfig,
    ownerPhoneForDefaults: string,
  ) {
    const allow = parseAllowlist(cfg.owner);
    this.ownerChat = new OwnerChat(d.prisma, d.transport, ownerPhoneForDefaults);
    this.outbox = new Outbox(
      {
        prisma: d.prisma,
        transport: d.transport,
        chatId: () => this.ownerChat.get(),
        sentIds: this.sentIds,
        media: d.media,
        log: d.log,
        onGiveUp: (row) =>
          void d.onAlert?.(
            `WhatsApp message ${row.kind} could not be delivered after repeated failures.`,
          ),
      },
      { voiceMaxChars: 600, ...cfg.outbox },
    );
    const inboxOpts: InboxOptions = {
      auth: {
        allow,
        selfChat: cfg.selfChat ?? false,
        maxAgeMs: (cfg.maxAgeMinutes ?? 30) * 60_000,
      },
      quietMs: cfg.quietMs,
      maxWaitMs: cfg.maxWaitMs,
      allowVoiceApproval: cfg.allowVoiceApproval,
      voiceReplies: cfg.voiceReplies,
    };
    this.inbox = new Inbox(
      {
        prisma: d.prisma,
        transport: d.transport,
        outbox: this.outbox,
        runs: d.runs,
        approvals: d.approvals,
        media: d.media,
        sentIds: this.sentIds,
        ownerChat: this.ownerChat,
        log: d.log,
      },
      inboxOpts,
    );
    this.settler = new Settler(
      d.prisma,
      this.outbox,
      { voiceReplies: cfg.voiceReplies, timezone: cfg.timezone },
      d.log,
    );
  }

  async start(): Promise<void> {
    this.inbox.start();
    this.outbox.start();
    this.settler.start();
    await this.d.transport.start({
      onMessage: async (m) => {
        const r = await this.inbox.receive(m);
        if (r === 'ignored' && this.cfg.discovery)
          this.d.log?.warn(
            { chatIds: m.chatIds, fromMe: m.fromMe },
            'DISCOVERY: ignored sender (not in WHATSAPP_OWNER)',
          );
      },
      onLink: (info) => void this.onLink(info),
      onReceipt: (id, receipt) => this.outbox.recordReceipt(id, receipt),
    });
  }

  async stop(): Promise<void> {
    this.inbox.stop();
    this.outbox.stop();
    this.settler.stop();
    if (this.alertTimer) clearTimeout(this.alertTimer);
    await this.d.transport.stop();
  }

  /** Delivers Notification rows (reminders, follow-ups, important-email alerts) through the durable outbox. */
  notificationChannel(): NotificationChannel {
    return {
      name: 'whatsapp',
      send: async (n) => {
        const e = {
          kind: n.kind.startsWith('followup') ? ('followup' as const) : ('notification' as const),
          refType: 'notification',
          refId: n.id,
        };
        const text = n.title && n.title !== n.body ? `*${n.title}*\n${n.body}` : n.body;
        await this.outbox.enqueueText(`notif:${n.id}`, text, e);
        await this.remember(text);
        // Files stored for this notice (a finished coding task's documents) follow it, however long it was held.
        const files = (n.data as { attachmentIds?: unknown } | null)?.attachmentIds;
        if (Array.isArray(files))
          for (const id of files.filter((x): x is string => typeof x === 'string').slice(0, 10))
            await this.outbox.enqueueFile(`notif:${n.id}:file:${id}`, id, undefined, e);
      },
    };
  }

  /**
   * Put what Alfred just sent on its own initiative (a reminder, a finished task) into the conversation the model reads,
   * so the owner's reply to it ("it's done") has something to refer to. Same append as memory's appendMessage; it must
   * never cost the owner the notice itself, so a failure here is only logged.
   */
  private async remember(text: string): Promise<void> {
    try {
      await this.d.prisma.$transaction(async (tx) => {
        const conv =
          (await tx.conversation.findFirst({
            orderBy: { updatedAt: 'desc' },
            select: { id: true },
          })) ?? (await tx.conversation.create({ data: {} }));
        await tx.conversation.update({ where: { id: conv.id }, data: { updatedAt: new Date() } });
        const last = await tx.message.findFirst({
          where: { conversationId: conv.id },
          orderBy: { seq: 'desc' },
          select: { seq: true },
        });
        await tx.message.create({
          data: {
            conversationId: conv.id,
            role: 'ASSISTANT',
            content: text.length > 700 ? `${text.slice(0, 699)}…` : text,
            seq: (last?.seq ?? 0) + 1,
          },
        });
      });
    } catch (e) {
      this.d.log?.warn({ err: String(e) }, 'could not record a notification in the conversation');
    }
  }

  private async onLink(info: LinkInfo): Promise<void> {
    const value = {
      provider: this.d.transport.name,
      state: info.state,
      qr: info.state === 'qr' ? info.qr : undefined,
      detail: info.detail,
      updatedAt: new Date().toISOString(),
    };
    await this.d.prisma.setting
      .upsert({ where: { key: LINK_KEY }, create: { key: LINK_KEY, value }, update: { value } })
      .catch(() => undefined);
    this.d.log?.info({ state: info.state, detail: info.detail }, 'whatsapp link state');

    if (info.state === 'ready') {
      this.outbox.kick(); // what queued up while the link was down goes out now
      this.downSince = undefined;
      if (this.alertTimer) clearTimeout(this.alertTimer);
      if (this.alerted) {
        this.alerted = false;
        await this.d.onAlert?.('WhatsApp link is back up.').catch(() => undefined);
      }
      return;
    }
    this.downSince ??= Date.now();
    // A logged-out link never heals by itself: alert at once. Anything else gets a grace period.
    const wait = info.state === 'logged_out' ? 0 : (this.cfg.alertAfterMs ?? 5 * 60_000);
    if (!this.alerted && !this.alertTimer) {
      this.alertTimer = setTimeout(() => {
        this.alertTimer = undefined;
        if (this.d.transport.link().state === 'ready') return;
        this.alerted = true;
        void this.d
          .onAlert?.(
            this.d.transport.link().state === 'logged_out'
              ? 'WhatsApp logged Alfred out. Re-link it: scan a new QR code (see docs/WHATSAPP.md).'
              : `WhatsApp link has been down for ${Math.round((Date.now() - (this.downSince ?? Date.now())) / 60_000)} minutes (${this.d.transport.link().state}).`,
          )
          .catch(() => undefined);
      }, wait);
      this.alertTimer.unref?.();
    }
  }
}
