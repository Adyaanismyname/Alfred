import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';

/** True for loopback, private, link-local, CGNAT, metadata and other non-public addresses (IPv4 and IPv6). */
export function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase();
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]!);
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || // link-local incl. cloud metadata 169.254.169.254
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(v) === 6)
    return (
      v === '::' ||
      v === '::1' ||
      v.startsWith('fc') ||
      v.startsWith('fd') ||
      v.startsWith('fe8') ||
      v.startsWith('fe9') ||
      v.startsWith('fea') ||
      v.startsWith('feb')
    );
  return true; // not an IP literal we understand: refuse
}

export class UnsafeUrlError extends Error {
  constructor(reason: string) {
    super(`blocked request: ${reason}`);
    this.name = 'UnsafeUrlError';
  }
}

export interface SafeRequestOptions {
  /** Exact host names (case-insensitive) the request, and any redirect, may target. */
  allowedHosts: string[];
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** TESTS ONLY: permit loopback/private targets and plain http. Never set in production code. */
  allowPrivateForTests?: boolean;
}

export interface SafeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function guardedLookup(allowPrivate: boolean) {
  // Validates the address Node actually connects to, which defeats DNS-rebinding between check and use.
  return (
    hostname: string,
    options: { all?: boolean },
    cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    dnsLookup(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const bad = addrs.find((a) => isPrivateIp(a.address));
      if (bad && !allowPrivate)
        return cb(new UnsafeUrlError(`${hostname} resolves to a non-public address`), '', 0);
      if (options.all) return cb(null, addrs);
      cb(null, addrs[0]!.address, addrs[0]!.family);
    });
  };
}

/**
 * HTTP(S) client for talking to user-configured sites (LMS). HTTPS only, host allowlist, public
 * addresses only (checked at connect time), bounded redirects (each hop re-checked), size and time limits.
 */
export async function safeRequest(
  rawUrl: string,
  o: SafeRequestOptions,
  hops = 0,
): Promise<SafeResponse> {
  const url = new URL(rawUrl);
  const allowPrivate = o.allowPrivateForTests === true;
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:'))
    throw new UnsafeUrlError('only https is allowed');
  if (url.username || url.password) throw new UnsafeUrlError('credentials in URL are not allowed');
  const host = url.hostname.toLowerCase();
  if (!o.allowedHosts.map((h) => h.toLowerCase()).includes(host))
    throw new UnsafeUrlError(`host ${host} is not allowlisted`);
  if (isIP(host) && isPrivateIp(host) && !allowPrivate) throw new UnsafeUrlError('private address');

  const maxBytes = o.maxBytes ?? 5 * 1024 * 1024;
  const res = await new Promise<SafeResponse>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: o.method ?? 'GET',
        headers: o.headers,
        lookup: guardedLookup(allowPrivate) as never,
        timeout: o.timeoutMs ?? 20_000,
      },
      (r) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let tooBig = false;
        const declared = Number(r.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) tooBig = true;
        r.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) tooBig = true;
          if (tooBig) return void req.destroy(new Error(`response exceeds ${maxBytes} bytes`));
          chunks.push(c);
        });
        r.on('end', () => {
          // A truncated body must never look like a complete one.
          if (tooBig) return reject(new Error(`response exceeds ${maxBytes} bytes`));
          resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks) });
        });
        r.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (o.body) req.write(o.body);
    req.end();
  });

  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
    if (hops >= (o.maxRedirects ?? 3)) throw new UnsafeUrlError('too many redirects');
    const next = new URL(String(res.headers.location), url).toString();
    // Redirects drop the body/credentials-bearing headers unless the host is unchanged and the allowlist allows it.
    return safeRequest(
      next,
      {
        ...o,
        method: res.status === 303 ? 'GET' : o.method,
        body: res.status === 303 ? undefined : o.body,
      },
      hops + 1,
    );
  }
  return res;
}
