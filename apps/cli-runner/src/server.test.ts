import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gh } from '@alfred/cli';
import { createLogger } from '@alfred/observability';
import { createRunnerServer } from './server.js';

const TOKEN = 'r'.repeat(40);
const log = createLogger({ service: 't', level: 'silent' });

async function start(o: Partial<Parameters<typeof createRunnerServer>[0]>) {
  const s = createRunnerServer({
    token: TOKEN,
    credentials: {},
    allowWrites: false,
    concurrency: 2,
    log,
    ...o,
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown, token = TOKEN) => {
    const res = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { s, call };
}

describe('cli runner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  const fake = join(dir, 'gh');
  writeFileSync(
    fake,
    `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === '--version') console.log('gh version 9.9.9 (fake)');
else console.log(JSON.stringify(a));
`,
  );
  chmodSync(fake, 0o755);
  let r: Awaited<ReturnType<typeof start>>;
  beforeAll(
    async () =>
      void (r = await start({ binaries: { gh: fake }, credentials: { GH_TOKEN: 'x'.repeat(30) } })),
  );
  afterAll(() => r.s.close());

  it('refuses callers without the token', async () => {
    expect((await r.call('/v1/programs', undefined, 'w'.repeat(40))).status).toBe(401);
    expect((await r.call('/v1/exec', { program: 'gh', args: ['pr', 'list'] }, '')).status).toBe(
      401,
    );
  });

  it('reports installed programs and whether their credential is present', async () => {
    expect((await r.call('/v1/programs')).body).toEqual({
      programs: [{ name: 'gh', version: '9.9.9', credential: true, writes: false }],
    });
  });

  it('re-validates every request itself and refuses writes unless enabled', async () => {
    const refused = await r.call('/v1/exec', { program: 'gh', args: ['auth', 'token'] });
    expect(refused).toMatchObject({ status: 400, body: { error: 'refused' } });
    expect(
      (await r.call('/v1/exec', { program: 'gh', args: ['pr', 'list', '--web'] })).status,
    ).toBe(400);
    expect((await r.call('/v1/exec', { program: 'sh', args: ['-c', 'id'] })).body).toEqual({
      error: 'unknown_program',
    });
    const w = await r.call('/v1/exec', {
      program: 'gh',
      args: ['issue', 'comment', '1', '--body=x'],
    });
    expect(w).toMatchObject({ status: 403, body: { error: 'writes_disabled' } });
    expect((await r.call('/v1/docs', { program: 'gh', command: 'auth token' })).status).toBe(400);
  });

  it('runs an allowed read and returns bounded, structured results', async () => {
    const ok = await r.call('/v1/exec', {
      program: 'gh',
      args: ['pr', 'list', '--repo=o/r', '--json=number'],
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      exitCode: 0,
      command: 'pr list',
      operation: 'read',
      stdout: '["pr","list","--repo=o/r","--json=number"]\n',
      timedOut: false,
      truncated: false,
    });
  });
});

// The real GitHub CLI on this machine, if installed (no credential: documentation and the unauthenticated error path).
const realGh = (() => {
  try {
    return execFileSync('sh', ['-c', 'command -v gh'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
})();
describe.skipIf(!realGh)('cli runner with the real gh binary', () => {
  let r: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    const cred = process.env.TEST_GH_TOKEN;
    r = await start({ binaries: { gh: realGh! }, credentials: cred ? { GH_TOKEN: cred } : {} });
  });
  afterAll(() => r.s.close());

  it('reads its version and full reference with a clean environment', async () => {
    const v = (await r.call('/v1/programs')).body as { programs: Array<{ version: string }> };
    expect(v.programs[0]!.version).toMatch(/^\d+\.\d+\.\d+$/);
    const d = (await r.call('/v1/docs', { program: 'gh' })).body as {
      stdout: string;
      exitCode: number;
    };
    expect(d.exitCode).toBe(0);
    expect(gh.parseReference(d.stdout).length).toBeGreaterThan(150);
    const h = (await r.call('/v1/docs', { program: 'gh', command: 'pr view' })).body as {
      stdout: string;
    };
    expect(gh.parseHelp('pr view', h.stdout).jsonFields).toContain('title');
  });

  it('a repository read either works (TEST_GH_TOKEN) or fails cleanly without any stored login', async () => {
    const x = (
      await r.call('/v1/exec', { program: 'gh', args: ['repo', 'view', 'cli/cli', '--json=name'] })
    ).body;
    if (process.env.TEST_GH_TOKEN)
      expect(x).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('"cli"') });
    // The user's own `gh auth login` (keychain, ~/.config/gh) must not be picked up by the sandbox.
    else expect(x.exitCode).not.toBe(0);
  });
});
