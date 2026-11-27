import { Prisma, type PrismaClient } from './generated/client.js';

/**
 * Durable single-use store for approval-grant nonces. Structurally satisfies
 * `NonceStore` from @alfred/permissions. Survives restarts and is shared by every process,
 * so a replayed grant is refused even after the MCP server or worker restarts.
 */
export class PostgresNonceStore {
  constructor(private readonly prisma: PrismaClient) {}

  async consume(nonce: string, expiresAt: number): Promise<boolean> {
    try {
      await this.prisma.consumedNonce.create({ data: { nonce, expiresAt: new Date(expiresAt) } });
      return true;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return false;
      throw e;
    }
  }

  /** Housekeeping: a nonce can only matter until its grant expires. */
  async purgeExpired(now = new Date()): Promise<number> {
    const r = await this.prisma.consumedNonce.deleteMany({ where: { expiresAt: { lt: now } } });
    return r.count;
  }
}
