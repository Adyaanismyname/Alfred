import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialCipher } from './crypto.js';
import { isPrivateIp, safeRequest, UnsafeUrlError } from './net-guard.js';
import {
  addDays,
  findFreeSlots,
  isValidTimezone,
  localDate,
  offsetMinutes,
  startOfDay,
  zonedToUtc,
} from './time.js';

describe('CredentialCipher', () => {
  const key = () => randomBytes(32).toString('base64');
  it('round-trips and never stores plaintext', () => {
    const c = CredentialCipher.fromEnv(key());
    const s = c.seal('refresh-token-SECRET', 'acct:oauth_refresh_token');
    expect(Buffer.concat([s.ciphertext, s.iv, s.tag]).toString('latin1')).not.toContain('SECRET');
    expect(c.open(s, 'acct:oauth_refresh_token')).toBe('refresh-token-SECRET');
  });
  it('rejects tampering and ciphertext moved to another row (AAD binding)', () => {
    const c = CredentialCipher.fromEnv(key());
    const s = c.seal('x', 'a:kind');
    expect(() => c.open(s, 'b:kind')).toThrow();
    const flipped = {
      ...s,
      ciphertext: Buffer.from(s.ciphertext.map((b, i) => (i === 0 ? b ^ 1 : b))),
    };
    expect(() => c.open(flipped, 'a:kind')).toThrow();
    expect(() => CredentialCipher.fromEnv(key()).open(s, 'a:kind')).toThrow(); // wrong key
  });
  it('supports key rotation: new writes use the new key, old rows still open', () => {
    const k1 = key();
    const old = CredentialCipher.fromEnv(k1, 1).seal('legacy', 'r');
    const rotated = CredentialCipher.fromEnv(key(), 2, { 1: k1 });
    expect(rotated.open(old, 'r')).toBe('legacy');
    expect(rotated.seal('new', 'r').keyVersion).toBe(2);
  });
  it('string form round-trips', () => {
    const c = CredentialCipher.fromEnv(key());
    expect(c.openFromString(c.sealToString('verifier', 'oauth:s1'), 'oauth:s1')).toBe('verifier');
  });
  it('refuses a key of the wrong size', () => {
    expect(() => CredentialCipher.fromEnv(Buffer.from('short').toString('base64'))).toThrow(
      /32 bytes/,
    );
  });
});

describe('isPrivateIp', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '224.0.0.1',
  ])('%s is private', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });
  it.each(['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111'])('%s is public', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});

describe('safeRequest', () => {
  let srv: Server;
  let base = '';
  const hits: string[] = [];
  beforeAll(async () => {
    srv = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/redir')
        return void res.writeHead(302, { location: 'http://evil.example.test/steal' }).end();
      if (req.url === '/big') return void res.end(Buffer.alloc(5000));
      res.end('hello');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => srv.close());
  const t = { allowPrivateForTests: true, allowedHosts: ['127.0.0.1'] };

  it('fetches from an allowlisted host', async () => {
    const r = await safeRequest(`${base}/ok`, t);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('hello');
  });
  it('refuses hosts outside the allowlist, plain http, and credentials in the URL (production settings)', async () => {
    await expect(
      safeRequest(`${base}/ok`, {
        allowedHosts: ['other.example.com'],
        allowPrivateForTests: true,
      }),
    ).rejects.toThrow(/not allowlisted/);
    await expect(safeRequest(`${base}/ok`, { allowedHosts: ['127.0.0.1'] })).rejects.toThrow(
      /only https/,
    );
    await expect(
      safeRequest('https://user:pw@good.example.com/', { allowedHosts: ['good.example.com'] }),
    ).rejects.toThrow(/credentials/);
  });
  it('refuses an allowlisted name that resolves to a private address (DNS-rebinding style)', async () => {
    // "localhost" is allowlisted but resolves to loopback: blocked at connect time.
    await expect(
      safeRequest('https://localhost:1/', { allowedHosts: ['localhost'] }),
    ).rejects.toThrow(UnsafeUrlError);
    await expect(
      safeRequest('https://169.254.169.254/latest/meta-data', {
        allowedHosts: ['169.254.169.254'],
      }),
    ).rejects.toThrow(/private/);
  });
  it('re-checks every redirect hop against the allowlist', async () => {
    await expect(safeRequest(`${base}/redir`, t)).rejects.toThrow(/not allowlisted/);
  });
  it('enforces the response size limit', async () => {
    await expect(safeRequest(`${base}/big`, { ...t, maxBytes: 1000 })).rejects.toThrow(/exceeds/);
  });
});

describe('time zones', () => {
  it('Asia/Karachi is UTC+5 with no DST', () => {
    expect(offsetMinutes(new Date('2026-07-01T00:00:00Z'), 'Asia/Karachi')).toBe(300);
    expect(
      zonedToUtc({ year: 2026, month: 12, day: 1, hour: 9 }, 'Asia/Karachi').toISOString(),
    ).toBe('2026-12-01T04:00:00.000Z');
  });
  it('handles DST correctly on both sides of a transition', () => {
    expect(
      zonedToUtc({ year: 2026, month: 3, day: 7, hour: 12 }, 'America/New_York').toISOString(),
    ).toBe('2026-03-07T17:00:00.000Z'); // EST
    expect(
      zonedToUtc({ year: 2026, month: 3, day: 9, hour: 12 }, 'America/New_York').toISOString(),
    ).toBe('2026-03-09T16:00:00.000Z'); // EDT
    expect(startOfDay('2026-03-08', 'America/New_York').toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    ); // 23-hour day
  });
  it('localDate honours the zone (an instant can be a different calendar day elsewhere)', () => {
    const d = new Date('2026-12-01T20:30:00Z');
    expect(localDate(d, 'UTC')).toBe('2026-12-01');
    expect(localDate(d, 'Asia/Karachi')).toBe('2026-12-02');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
  it('validates zone names', () => {
    expect(isValidTimezone('Asia/Karachi')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
  });

  describe('findFreeSlots', () => {
    const tz = 'Asia/Karachi';
    const at = (day: number, h: number, m = 0) =>
      zonedToUtc({ year: 2026, month: 12, day, hour: h, minute: m }, tz);
    const range = { start: at(1, 0), end: at(2, 0) }; // Tue 1 Dec 2026
    it('subtracts busy time from working hours', () => {
      const slots = findFreeSlots(
        [
          { start: at(1, 10), end: at(1, 12) },
          { start: at(1, 14), end: at(1, 15) },
        ],
        range,
        60,
        tz,
      );
      expect(slots.map((s) => [s.start.toISOString(), s.end.toISOString()])).toEqual([
        [at(1, 9).toISOString(), at(1, 10).toISOString()],
        [at(1, 12).toISOString(), at(1, 14).toISOString()],
        [at(1, 15).toISOString(), at(1, 18).toISOString()],
      ]);
    });
    it('drops gaps shorter than requested, merges overlaps, and skips weekends', () => {
      expect(
        findFreeSlots(
          [
            { start: at(1, 9), end: at(1, 17, 30) },
            { start: at(1, 10), end: at(1, 11) },
          ],
          range,
          60,
          tz,
        ),
      ).toEqual([]);
      expect(findFreeSlots([], { start: at(5, 0), end: at(7, 0) }, 30, tz)).toEqual([]); // Sat-Sun
    });
  });
});
