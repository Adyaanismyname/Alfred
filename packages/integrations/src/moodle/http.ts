import { constants } from 'node:crypto';
import { request } from 'node:https';
import { Readable } from 'node:stream';

/**
 * `fetch` for the LMS only. NUST's server does not support RFC 5746 secure renegotiation, which OpenSSL 3 (Node 17+)
 * refuses by default ("unsafe legacy renegotiation disabled"); browsers and curl still connect. This allows exactly
 * that legacy handshake and nothing else: certificates are verified as usual, redirects are never followed.
 */
export const lmsFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : typeof init.body === 'string' || init.body instanceof URLSearchParams
          ? String(init.body)
          : undefined;
    if (init?.body && body === undefined) return reject(new TypeError('unsupported body type'));
    const req = request(
      url,
      {
        method: init?.method ?? 'GET',
        headers: {
          ...headers,
          ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
        },
        secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT,
        signal: init?.signal ?? undefined,
      },
      (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers))
          if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const status = res.statusCode ?? 502;
        const noBody = status === 204 || status === 304 || (status >= 100 && status < 200);
        if (noBody) res.resume();
        resolve(
          new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers: h,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
