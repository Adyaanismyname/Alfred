import { describe, expect, it } from 'vitest';
import { GitHubError, GitHubRepos } from './github.js';

/** Just enough of GitHub for creating a repository and committing to its default branch. */
function fakeGitHub(opts: { exists?: boolean; foreign?: boolean; denyCreate?: number } = {}) {
  const calls: string[] = [];
  let head = 'c0';
  const commits = new Map<string, { message: string; parents: string[]; tree: string }>([
    [
      'c0',
      {
        message: opts.foreign ? 'real work' : 'Initial commit',
        parents: opts.foreign ? ['c-1'] : [],
        tree: 't0',
      },
    ],
  ]);
  const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const m = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(`${m} ${path}`);
    const repo = {
      full_name: 'me/new',
      html_url: 'https://github.com/me/new',
      default_branch: 'main',
    };
    if (m === 'POST' && path === '/user/repos')
      return opts.denyCreate
        ? json({ message: 'Resource not accessible' }, opts.denyCreate)
        : opts.exists
          ? json({ message: 'name already exists' }, 422)
          : json(repo, 201);
    if (path === '/user') return json({ login: 'me' });
    if (m === 'GET' && path === '/repos/me/new') return json(repo);
    if (m === 'PATCH' && path === '/repos/me/new/git/refs/heads/main') {
      head = String(body.sha);
      return json({});
    }
    if (m === 'GET' && path === '/repos/me/new/git/ref/heads/main')
      return json({ object: { sha: head } });
    if (m === 'GET' && path.startsWith('/repos/me/new/git/commits/')) {
      const c = commits.get(path.split('/').pop()!)!;
      return json({
        message: c.message,
        parents: c.parents.map((sha) => ({ sha })),
        tree: { sha: c.tree },
      });
    }
    if (m === 'POST' && path.endsWith('/git/blobs')) return json({ sha: 'b1' }, 201);
    if (m === 'POST' && path.endsWith('/git/trees')) return json({ sha: 't1' }, 201);
    if (m === 'POST' && path.endsWith('/git/commits')) {
      commits.set('c1', {
        message: String(body.message),
        parents: body.parents as string[],
        tree: 't1',
      });
      return json({ sha: 'c1' }, 201);
    }
    return json({ message: 'unexpected' }, 500);
  }) as typeof fetch;
  return { gh: new GitHubRepos('t'.repeat(30), { fetch }), calls, head: () => head };
}

const req = {
  name: 'new',
  description: 'd',
  private: true,
  message: 'Add work from Alfred (abc1234)',
  changes: [{ path: 'a.txt', mode: '100644' as const, content: 'aGk=' }],
};

describe('GitHubRepos.createRepoWithFiles', () => {
  it('creates the repository privately and commits to the default branch', async () => {
    const f = fakeGitHub();
    const r = await f.gh.createRepoWithFiles(req);
    expect(r).toMatchObject({
      repo: 'me/new',
      commitSha: 'c1',
      created: true,
      defaultBranch: 'main',
    });
    expect(f.head()).toBe('c1');
  });

  it('a retry that finds its own commit does not write again', async () => {
    const f = fakeGitHub({ exists: true });
    await f.gh.createRepoWithFiles(req); // fresh repo left behind by an interrupted attempt: accepted
    const writes = f.calls.filter((c) => c.startsWith('POST /repos')).length;
    const again = await f.gh.createRepoWithFiles(req);
    expect(again).toMatchObject({ commitSha: 'c1', created: false });
    expect(f.calls.filter((c) => c.startsWith('POST /repos')).length).toBe(writes);
  });

  it('refuses a repository that already has other content, writing nothing to it', async () => {
    const f = fakeGitHub({ exists: true, foreign: true });
    await expect(f.gh.createRepoWithFiles(req)).rejects.toThrow(
      /already exists with other content/,
    );
    expect(f.calls.filter((c) => c.startsWith('POST /repos'))).toEqual([]);
    expect(f.head()).toBe('c0');
  });

  it('says what the token lacks when GitHub refuses to create', async () => {
    const f = fakeGitHub({ denyCreate: 403 });
    const e = await f.gh.createRepoWithFiles(req).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GitHubError);
    expect((e as Error).message).toMatch(/Administration/);
  });
});
