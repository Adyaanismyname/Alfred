import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './index.js';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, log: createLogger({ service: 't', level: 'info', destination }) };
}

describe('logger redaction', () => {
  it('never writes tokens, cookies, auth headers or message bodies', () => {
    const { lines, log } = capture();
    log.info(
      {
        token: 'tok-SECRET',
        refreshToken: 'rt-SECRET',
        headers: { authorization: 'Bearer SECRET', cookie: 'sid=SECRET' },
        req: { headers: { authorization: 'Bearer SECRET' } },
        email: { body: 'private email text', subject: 'hello' },
        nested: { password: 'pw-SECRET' },
      },
      'event',
    );
    const out = lines.join('');
    expect(out).not.toMatch(/SECRET|private email text/);
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('hello'); // non-sensitive fields still logged
  });
});
