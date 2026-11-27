/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { PrismaClient } from '@alfred/database';
import { CredentialCipher } from '@alfred/integrations';
import { dbDescribe, resetDb, testPrisma } from '../../../../tests/helpers/db.js';
import { BaileysTransport, sealedAuthState } from './baileys.js';

// Minimal stand-in for the parts of Baileys the session store uses (the real library is opt-in and not installed).
const B = {
  initAuthCreds: () => ({
    registrationId: 7,
    noiseKey: { private: Buffer.from('noise-secret'), public: Buffer.from('pub') },
  }),
  BufferJSON: {
    replacer: (_k: string, v: any) =>
      Buffer.isBuffer(v) || v?.type === 'Buffer'
        ? { type: 'Buffer', data: Buffer.from(v.data ?? v).toString('base64') }
        : v,
    reviver: (_k: string, v: any) => (v?.type === 'Buffer' ? Buffer.from(v.data, 'base64') : v),
  },
  proto: { Message: { AppStateSyncKeyData: { fromObject: (o: unknown) => ({ wrapped: o }) } } },
};

dbDescribe('Baileys session storage', () => {
  let prisma: PrismaClient;
  const cipher = () => CredentialCipher.fromEnv(randomBytes(32).toString('base64'));
  beforeAll(() => void (prisma = testPrisma()));
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDb(prisma));

  it('persists credentials and keys sealed: no plaintext secret ever reaches the database', async () => {
    const c = cipher();
    const a = await sealedAuthState(prisma, c, B);
    await a.saveCreds();
    await a.state.keys.set({
      session: { 'a@s.whatsapp.net': Buffer.from('ratchet-secret') as never },
    });
    const rows = await prisma.channelSession.findMany();
    expect(rows.length).toBe(2);
    expect(rows.map((r) => r.value).join('')).not.toMatch(/noise-secret|ratchet-secret|c2VjcmV0/);

    const b = await sealedAuthState(prisma, c, B); // "restart"
    expect(Buffer.from((b.state.creds as any).noiseKey.private).toString()).toBe('noise-secret');
    const got = await b.state.keys.get('session', ['a@s.whatsapp.net', 'missing']);
    expect(Buffer.from(got['a@s.whatsapp.net'] as never).toString()).toBe('ratchet-secret');
    expect(got['missing']).toBeUndefined();
    expect((await b.state.keys.get('app-state-sync-key', ['k']))['k']).toBeUndefined();
  });

  it('refuses a different key and a row moved onto another name; deleting a key removes it', async () => {
    const c = cipher();
    const a = await sealedAuthState(prisma, c, B);
    await a.state.keys.set({
      session: { x: Buffer.from('s1') as never, y: Buffer.from('s2') as never },
    });
    await expect(
      sealedAuthState(prisma, cipher(), B).then((s) => s.state.keys.get('session', ['x'])),
    ).rejects.toThrow();
    const x = await prisma.channelSession.findFirstOrThrow({ where: { key: 'session-x' } });
    await prisma.channelSession.update({
      where: { channel_key: { channel: x.channel, key: 'session-y' } },
      data: { value: x.value },
    });
    await expect(a.state.keys.get('session', ['y'])).rejects.toThrow();
    await a.state.keys.set({ session: { x: null } });
    expect(await prisma.channelSession.count({ where: { key: 'session-x' } })).toBe(0);
  });

  it('forgets the linked device on logout so the next start shows a QR code', async () => {
    const a = await sealedAuthState(prisma, cipher(), B);
    await a.saveCreds();
    await a.clear();
    expect(await prisma.channelSession.count()).toBe(0);
  });

  it('explains how to opt in when the library is not installed, instead of crashing', async () => {
    const t = new BaileysTransport({
      prisma,
      cipher: cipher(),
      load: async () => {
        throw new Error('nope');
      },
    });
    await expect(t.start({ onMessage: async () => {}, onLink: () => {} })).rejects.toThrow(
      /not installed/,
    );
    expect(t.link()).toMatchObject({ state: 'failed' });
  });
});
