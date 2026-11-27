import type { PrismaClient } from '@alfred/database';
import type { WhatsAppTransport } from './types.js';

const KEY = 'whatsapp.chat';

/** Where to send messages to the owner: the chat id they last wrote from, else the provider's default address. */
export class OwnerChat {
  private cached: string | undefined;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly transport: WhatsAppTransport,
    private readonly ownerPhone: string,
  ) {}

  async get(): Promise<string> {
    if (this.cached) return this.cached;
    const s = await this.prisma.setting.findUnique({ where: { key: KEY } });
    const v = (s?.value as { chatId?: string } | null)?.chatId;
    this.cached = v ?? this.transport.defaultChatId(this.ownerPhone);
    return this.cached;
  }

  async remember(chatId: string): Promise<void> {
    if (this.cached === chatId) return;
    this.cached = chatId;
    await this.prisma.setting.upsert({
      where: { key: KEY },
      create: { key: KEY, value: { chatId } },
      update: { value: { chatId } },
    });
  }
}
