import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  gh,
  Limiter,
  parseCobraHelp,
  redact,
  runProgram,
  validateArgs,
  type FlagDoc,
} from './index.js';

// Real gh 2.54.0 output (`gh help reference`, `gh <cmd> --help`), captured from the binary.
const fx = (f: string) => readFileSync(join(__dirname, '../fixtures', f), 'utf8');
const ref = gh.parseReference(fx('gh-2.54.0-reference.md'));
const docsOf = (c: string): FlagDoc[] => ref.find((d) => d.command === c)?.flags ?? [];
const v = (args: string[], c = args.slice(0, 2).join(' ')) => validateArgs(gh, args, docsOf(c));
const refused = (args: string[], c?: string) => {
  const r = v(args, c);
  return r.ok ? null : r.reason;
};

describe('gh documentation', () => {
  it('parses every command of the real reference with its flags', () => {
    expect(ref.length).toBeGreaterThan(150);
    const view = ref.find((d) => d.command === 'pr view')!;
    expect(view.summary).toBe('View a pull request');
    expect(view.flags).toContainEqual({ long: '--json', takesValue: true });
    expect(view.flags).toContainEqual({ long: '--web', short: '-w', takesValue: false });
    expect(ref.find((d) => d.command === 'api')!.flags).toContainEqual({
      long: '--method',
      short: '-X',
      takesValue: true,
    });
    expect(Object.keys(gh.commands).filter((c) => !ref.some((d) => d.command === c))).toEqual([]);
  });
  it('parses the newer reference format too (gh 2.104: no backticks, booleans as --flag[=true|false])', () => {
    const r2 = gh.parseReference(fx('gh-2.104.0-reference.md'));
    expect(Object.keys(gh.commands).filter((c) => !r2.some((d) => d.command === c))).toEqual([]);
    const view = r2.find((d) => d.command === 'pr view')!;
    expect(view.flags).toContainEqual({ long: '--web', short: '-w', takesValue: false });
    expect(view.flags).toContainEqual({ long: '--json', takesValue: true });
    expect(validateArgs(gh, ['pr', 'view', '1', '-w'], view.flags)).toMatchObject({ ok: false });
    expect(
      validateArgs(gh, ['pr', 'view', '1', '-R', 'o/r', '--json', 'title'], view.flags),
    ).toMatchObject({ ok: true });
    const h = parseCobraHelp(fx('gh-2.104.0-run-view.help.txt'));
    expect(h.jsonFields).toContain('conclusion');
    expect(h.flags).toContainEqual({ long: '--log-failed', takesValue: false });
  });

  it('reads examples, JSON fields and inherited flags from --help', () => {
    const h = parseCobraHelp(fx('gh-2.54.0-run-view.help.txt'));
    expect(h.usage).toBe('gh run view [<run-id>] [flags]');
    expect(h.jsonFields).toContain('conclusion');
    expect(h.examples).toContain('gh run view --log --job 456789');
    expect(h.flags).toContainEqual({ long: '--repo', short: '-R', takesValue: true });
    expect(h.flags).toContainEqual({ long: '--log-failed', takesValue: false });
  });
});

describe('gh argument validation', () => {
  it('canonicalises a read to long flags and classifies writes', () => {
    const r = v([
      'pr',
      'list',
      '-R',
      'cli/cli',
      '--json',
      'number,title',
      '-L',
      '5',
      '--state=open',
    ]);
    expect(r).toMatchObject({
      ok: true,
      operation: 'read',
      command: 'pr list',
      argv: ['pr', 'list', '--repo=cli/cli', '--json=number,title', '--limit=5', '--state=open'],
    });
    // the runner re-validates the canonical form without documentation
    expect(validateArgs(gh, (r as { argv: string[] }).argv)).toMatchObject({ ok: true });
    expect(v(['issue', 'comment', '12', '--body', 'hi', '-R', 'o/r'])).toMatchObject({
      ok: true,
      operation: 'write',
    });
    expect(v(['api', 'repos/cli/cli/pulls', '--jq', '.[].title'], 'api')).toMatchObject({
      ok: true,
      operation: 'read',
    });
    expect(v(['run', 'view', '123', '--log-failed', '-R', 'o/r'])).toMatchObject({ ok: true });
  });

  it('refuses commands that manage credentials, run code or touch local files', () => {
    for (const a of [
      ['auth', 'token'],
      ['auth', 'login', '--with-token'],
      ['alias', 'set', 'x', '!sh -c id'],
      ['extension', 'install', 'evil/gh-x'],
      ['extension', 'exec', 'x'],
      ['config', 'set', 'editor', 'vim'],
      ['secret', 'list'],
      ['codespace', 'ssh'],
      ['browse'],
      ['repo', 'clone', 'o/r'],
      ['co', '12'],
      ['run', 'download', '1'],
      ['release', 'download', 'v1'],
      ['gist', 'create', '/etc/passwd'],
      ['ssh-key', 'add', 'k'],
      ['--version'],
    ])
      expect(refused(a), a.join(' ')).toMatch(/not an allowed gh command/);
  });

  it('refuses flags that read files, open programs, change host or bypass protection', () => {
    expect(refused(['pr', 'view', '1', '--web'])).toMatch(/not allowed/);
    expect(refused(['pr', 'view', '1', '-w'])).toMatch(/not allowed/); // resolved through the docs
    expect(refused(['issue', 'create', '-t', 'x', '--body-file', '/etc/passwd'])).toMatch(
      /not allowed/,
    );
    expect(refused(['issue', 'create', '-t', 'x', '-F', '/etc/passwd'])).toMatch(/not allowed/);
    expect(refused(['pr', 'merge', '1', '--admin'])).toMatch(/not allowed/);
    expect(refused(['issue', 'create', '--editor'])).toMatch(/not allowed/);
    expect(refused(['release', 'create', 'v1', '/etc/passwd'])).toMatch(/files on disk/);
    expect(refused(['pr', 'view', '1', '--no-such-flag'])).toMatch(/not a documented flag/);
    expect(refused(['pr', 'view', '1', '-Z'])).toMatch(/not a documented flag/);
    expect(refused(['pr', 'list', '-wR', 'o/r'])).toMatch(/combine no flags/);
  });

  it('keeps gh api read-only and on github.com', () => {
    const api = (...a: string[]) => refused(['api', ...a], 'api');
    expect(api('repos/o/r', '-X', 'POST')).toMatch(/only --method GET/);
    expect(api('repos/o/r', '--method=delete')).toMatch(/only --method GET/);
    expect(api('repos/o/r', '-X', 'get')).toBeNull();
    expect(api('repos/o/r/issues', '-f', 'title=x')).toMatch(/read-only/);
    expect(api('repos/o/r', '-F', 'x=@/etc/passwd')).toMatch(/read-only/);
    expect(api('repos/o/r', '--input', '/etc/passwd')).toMatch(/not allowed|read-only/);
    expect(api('graphql', '-f', 'query=mutation{}')).toMatch(/read-only|graphql/);
    expect(api('graphql')).toMatch(/graphql/);
    expect(api('https://evil.example/x')).toMatch(/github.com|REST path/);
    expect(api('repos/o/r', '--hostname', 'evil.example')).toMatch(/not allowed/);
    expect(api('repos/o/r', '-H', 'X-HTTP-Method-Override: DELETE')).toMatch(/Accept header/);
    expect(api('repos/o/r', '-H', 'Accept: application/vnd.github.raw')).toBeNull();
    expect(api('repos/o/r', '--verbose')).toMatch(/read-only/); // would print request headers
    expect(api()).toMatch(/exactly one endpoint/);
  });

  it('only targets repositories and URLs on github.com', () => {
    expect(refused(['pr', 'list', '-R', 'evil.example/o/r'])).toMatch(/OWNER\/REPO/);
    expect(refused(['issue', 'view', 'https://evil.example/o/r/issues/1'])).toMatch(/github.com/);
    expect(refused(['issue', 'view', 'https://github.com/o/r/issues/1'])).toBeNull();
    expect(refused(['search', 'code', 'repo:cli/cli language:go'])).toBeNull();
  });

  it('bounds the argument list and treats shell syntax as plain text', () => {
    expect(refused([])).toBe('no arguments');
    expect(refused(['pr', 'list', ...Array.from({ length: 70 }, () => 'x')])).toMatch(/at most/);
    expect(refused(['pr', 'list', 'a\0b'])).toMatch(/NUL/);
    expect(v(['issue', 'comment', '1', '--body', '$(id); rm -rf / `x` | cat'])).toMatchObject({
      ok: true,
    });
    // without documentation only long flags are accepted
    expect(validateArgs(gh, ['pr', 'list', '-L', '5'])).toMatchObject({ ok: false });
    expect(validateArgs(gh, ['pr', 'list', '--web'])).toMatchObject({ ok: false });
  });
});

describe('sandboxed execution', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  const fake = join(dir, 'gh');
  writeFileSync(
    fake,
    `#!${process.execPath}
const [mode, ...rest] = process.argv.slice(2);
if (mode === 'env') console.log(JSON.stringify({ env: process.env, cwd: process.cwd(), argv: rest }));
if (mode === 'token') console.log('token=' + process.env.GH_TOKEN + ' other=ghp_' + 'a'.repeat(36));
if (mode === 'flood') { const b = 'x'.repeat(65536); const w = () => { while (process.stdout.write(b)); process.stdout.once('drain', w); }; w(); }
if (mode === 'hang') { require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore' }); setInterval(() => {}, 1000); }
if (mode === 'fail') { console.error('HTTP 404: Not Found'); process.exit(1); }
`,
  );
  chmodSync(fake, 0o755);
  const TOKEN = 'github_pat_' + 'Z'.repeat(40);
  const run = (args: string[], o: Partial<Parameters<typeof runProgram>[2]> = {}) =>
    runProgram(gh, args, {
      timeoutMs: 5000,
      maxBytes: 1 << 20,
      credentials: { GH_TOKEN: TOKEN, AWS_SECRET: 'nope' },
      binary: fake,
      tmpRoot: dir,
      ...o,
    });

  it('gives the program only its fixed environment and its own credential, literal arguments, an empty home', async () => {
    process.env.SUPER_SECRET = 'must-not-leak';
    const r = await run(['env', '$(id)', ';', 'a b', '*']);
    delete process.env.SUPER_SECRET;
    const j = JSON.parse(r.stdout) as { env: Record<string, string>; cwd: string; argv: string[] };
    expect(j.argv).toEqual(['$(id)', ';', 'a b', '*']);
    expect(j.env.SUPER_SECRET).toBeUndefined();
    expect(j.env.AWS_SECRET).toBeUndefined();
    expect(j.env.GH_TOKEN).toBe('[REDACTED]'); // present for gh, scrubbed from what it prints
    expect(j.env.GH_CONFIG_DIR).toContain(j.cwd.split('/').pop());
    // (macOS adds __CF_USER_TEXT_ENCODING to every process itself)
    expect(
      Object.keys(j.env)
        .filter((k) => !k.startsWith('__CF_'))
        .sort(),
    ).toEqual([...Object.keys(gh.env('/x')), 'GH_TOKEN'].sort());
    expect(r.stdout).not.toContain(TOKEN);
    expect(readdirSync(dir).filter((f) => f.startsWith('cli-gh-'))).toEqual([]); // home removed
  });

  it('redacts the credential and credential-shaped strings from output', async () => {
    const r = await run(['token']);
    expect(r.stdout).toBe('token=[REDACTED] other=[REDACTED]\n');
    expect(redact('x ghp_' + 'b'.repeat(36) + ' y', [], gh.secretPatterns)).toBe('x [REDACTED] y');
  });

  it('kills the whole process group on timeout and stops reading at the output cap', async () => {
    const t0 = Date.now();
    const r = await run(['hang'], { timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    const f = await run(['flood'], { maxBytes: 100_000 });
    expect(f.truncated).toBe(true);
    expect(f.stdout.length).toBe(100_000);
    const e = await run(['fail']);
    expect(e).toMatchObject({ exitCode: 1, stderr: 'HTTP 404: Not Found\n', timedOut: false });
  });

  it('a missing binary is a failed run, not a crash', async () => {
    const r = await run(['env'], { binary: join(dir, 'nope') });
    expect(r.signal).toBe('spawn_failed');
    expect(existsSync(dir)).toBe(true);
  });

  it('limits concurrency and refuses beyond the queue', async () => {
    const l = new Limiter(1, 1);
    let release!: () => void;
    const a = l.run(() => new Promise<void>((r) => (release = r)));
    const b = l.run(async () => 'b');
    await expect(l.run(async () => 'c')).rejects.toThrow('busy');
    release();
    await a;
    expect(await b).toBe('b');
  });
});
