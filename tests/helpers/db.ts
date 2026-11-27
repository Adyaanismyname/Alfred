import { describe } from 'vitest';
import { createPrisma, ensureOwnerUser, type PrismaClient } from '@alfred/database';

/** DB-backed suites run only when TEST_DATABASE_URL is set (see infrastructure/deployment/test-db.sh). */
export const TEST_DB_URL = process.env.TEST_DATABASE_URL;
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
export const dbDescribe = TEST_DB_URL ? describe : describe.skip;
export const redisDescribe = TEST_DB_URL && TEST_REDIS_URL ? describe : describe.skip;

if (TEST_DB_URL && !/alfred_test/.test(TEST_DB_URL)) {
  throw new Error(
    'TEST_DATABASE_URL must point at a database named alfred_test (tests TRUNCATE all tables)',
  );
}

export function testPrisma(): PrismaClient {
  return createPrisma(TEST_DB_URL!);
}

/** Empties every table except migration history, then creates the single owner. */
export async function resetDb(prisma: PrismaClient) {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
  return ensureOwnerUser(prisma, { displayName: 'Test Owner' });
}
