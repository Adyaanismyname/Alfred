import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface Sealed {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  keyVersion: number;
}

/**
 * AES-256-GCM with key versions (rotation) and per-row AAD. The AAD (e.g. `<accountId>:<kind>`) is
 * authenticated, so a ciphertext copied onto another row fails to decrypt instead of being accepted.
 */
export class CredentialCipher {
  private readonly keys = new Map<number, Buffer>();

  constructor(
    private readonly currentVersion: number,
    keys: Record<number, Buffer>,
  ) {
    for (const [v, k] of Object.entries(keys)) {
      if (k.length !== 32) throw new Error(`encryption key v${v} must be 32 bytes`);
      this.keys.set(Number(v), k);
    }
    if (!this.keys.has(currentVersion))
      throw new Error('current encryption key version is missing');
  }

  /** `current` is base64 of 32 random bytes (`openssl rand -base64 32`). `previous` keys still decrypt. */
  static fromEnv(
    current: string,
    version = 1,
    previous: Record<number, string> = {},
  ): CredentialCipher {
    const keys: Record<number, Buffer> = { [version]: Buffer.from(current, 'base64') };
    for (const [v, k] of Object.entries(previous)) keys[Number(v)] = Buffer.from(k, 'base64');
    return new CredentialCipher(version, keys);
  }

  seal(plaintext: string, aad: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.keys.get(this.currentVersion)!, iv);
    c.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    return { ciphertext, iv, tag: c.getAuthTag(), keyVersion: this.currentVersion };
  }

  open(s: Sealed, aad: string): string {
    const key = this.keys.get(s.keyVersion);
    if (!key) throw new Error(`no key for version ${s.keyVersion}`);
    const d = createDecipheriv('aes-256-gcm', key, s.iv);
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(s.tag);
    return Buffer.concat([d.update(s.ciphertext), d.final()]).toString('utf8');
  }

  /** Compact string form for short-lived values (e.g. the PKCE verifier): `iv.tag.ciphertext.version`. */
  sealToString(plaintext: string, aad: string): string {
    const s = this.seal(plaintext, aad);
    return (
      [s.iv, s.tag, s.ciphertext].map((b) => b.toString('base64url')).join('.') + '.' + s.keyVersion
    );
  }

  openFromString(packed: string, aad: string): string {
    const [iv, tag, ct, ver] = packed.split('.');
    if (!iv || !tag || !ct || !ver) throw new Error('malformed sealed value');
    return this.open(
      {
        iv: Buffer.from(iv, 'base64url'),
        tag: Buffer.from(tag, 'base64url'),
        ciphertext: Buffer.from(ct, 'base64url'),
        keyVersion: Number(ver),
      },
      aad,
    );
  }
}
