import type { CodingChange } from '@alfred/contracts';

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface PublishRequest {
  repo: string;
  base: string;
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  draft: boolean;
  changes: CodingChange[];
}

export interface PublishResult {
  number: number;
  url: string;
  commitSha: string;
  /** false: the pull request (or the identical commit) already existed, nothing new was created. */
  created: boolean;
}

/**
 * Publishes a task's branch through GitHub's REST API (Git data + pull requests), from the files the runner reports.
 * The token lives only in mcp-server, never where Claude runs. Idempotent: running it again after an unknown outcome
 * reuses the branch commit (same tree) and the open pull request instead of making new ones.
 */
export class GitHubRepos {
  constructor(
    private readonly token: string,
    private readonly o: { api?: string; fetch?: typeof fetch } = {},
  ) {}

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    allow404 = false,
  ): Promise<T | null> {
    const res = await (this.o.fetch ?? fetch)(`${this.o.api ?? 'https://api.github.com'}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'alfred',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (allow404 && res.status === 404) return null;
    const j = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (!res.ok)
      throw new GitHubError(
        res.status,
        `GitHub ${method} ${path.split('?')[0]} failed (${res.status}): ${String(j.message ?? '').slice(0, 200)}`,
      );
    return j;
  }

  async publish(p: PublishRequest): Promise<PublishResult> {
    const r = `/repos/${p.repo}`;
    const ref = await this.req<{ object: { sha: string } }>(
      'GET',
      `${r}/git/ref/heads/${p.branch}`,
      undefined,
      true,
    );
    const parent = ref?.object.sha ?? p.baseSha;
    const [parentCommit, baseCommit] = await Promise.all([
      this.req<{ tree: { sha: string } }>('GET', `${r}/git/commits/${parent}`),
      this.req<{ tree: { sha: string } }>('GET', `${r}/git/commits/${p.baseSha}`),
    ]);
    // The tree is the base plus every change: the same work always gives the same tree.
    const entries = [];
    for (const c of p.changes) {
      if ('deleted' in c) entries.push({ path: c.path, mode: '100644', type: 'blob', sha: null });
      else {
        const blob = await this.req<{ sha: string }>('POST', `${r}/git/blobs`, {
          content: c.content,
          encoding: 'base64',
        });
        entries.push({ path: c.path, mode: c.mode, type: 'blob', sha: blob!.sha });
      }
    }
    const tree = await this.req<{ sha: string }>('POST', `${r}/git/trees`, {
      base_tree: baseCommit!.tree.sha,
      tree: entries,
    });
    let commitSha = parent;
    if (tree!.sha !== parentCommit!.tree.sha) {
      const commit = await this.req<{ sha: string }>('POST', `${r}/git/commits`, {
        message: p.title,
        tree: tree!.sha,
        parents: [parent],
      });
      commitSha = commit!.sha;
      if (ref)
        await this.req('PATCH', `${r}/git/refs/heads/${p.branch}`, {
          sha: commitSha,
          force: false,
        });
      else
        await this.req('POST', `${r}/git/refs`, { ref: `refs/heads/${p.branch}`, sha: commitSha });
    }
    const owner = p.repo.split('/')[0];
    const open = await this.req<Array<{ number: number; html_url: string }>>(
      'GET',
      `${r}/pulls?state=open&head=${encodeURIComponent(`${owner}:${p.branch}`)}`,
    );
    if (open?.[0])
      return { number: open[0].number, url: open[0].html_url, commitSha, created: false };
    const pr = await this.req<{ number: number; html_url: string }>('POST', `${r}/pulls`, {
      title: p.title,
      head: p.branch,
      base: p.base,
      body: p.body,
      draft: p.draft,
    });
    return { number: pr!.number, url: pr!.html_url, commitSha, created: true };
  }

  /** An independent read of the pull request, for verifying that the publish really happened. */
  async pull(repo: string, number: number) {
    return this.req<{
      state: string;
      html_url: string;
      head: { ref: string; sha: string };
      base: { ref: string };
      mergeable: boolean | null;
    }>('GET', `/repos/${repo}/pulls/${number}`, undefined, true);
  }
}
