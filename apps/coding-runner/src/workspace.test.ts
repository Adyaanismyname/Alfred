import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Workspaces } from './workspace.js';

// This message is sent to the owner's chat, stored and shown to the model: it must never carry the token.
it('a failed clone names the git command and never the GitHub token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alfred-ws-'));
  const token = 'github_pat_notarealtoken_0123456789';
  try {
    const ws = new Workspaces({
      root,
      remote: () => join(root, 'no-such-repository'),
      readToken: token,
      maxDiskMb: 8192,
    });
    const e = (await ws.prepare('t1', 'o/r', null, 'claude/x').catch((x: unknown) => x)) as Error;
    expect(e.message).toContain('git clone failed');
    for (const secret of [
      token,
      Buffer.from(`x-access-token:${token}`).toString('base64'),
      'AUTHORIZATION',
    ])
      expect(e.message).not.toContain(secret);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
