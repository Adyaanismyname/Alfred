import type { PrismaClient } from './generated/client.js';

/** Alfred is single-user: there is exactly one owner row, created on first start. */
export async function ensureOwnerUser(
  prisma: PrismaClient,
  defaults: { displayName?: string; timezone?: string } = {},
) {
  const existing = await prisma.user.findFirst({ orderBy: { createdAt: 'asc' } });
  if (existing) return existing;
  return prisma.user.create({
    data: {
      displayName: defaults.displayName ?? 'Owner',
      timezone: defaults.timezone ?? 'Asia/Karachi',
    },
  });
}
