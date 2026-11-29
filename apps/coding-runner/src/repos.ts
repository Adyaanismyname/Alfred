import type { CodingRepo } from '@alfred/contracts';

/**
 * Every repository the read-only token can see, most recently pushed first (up to 300). The token's own scope is the
 * limit: a fine-grained token with "All repositories" lists them all, one with selected repositories lists those.
 */
export async function listGitHubRepos(
  token: string,
  f: typeof fetch = fetch,
): Promise<CodingRepo[]> {
  const out: CodingRepo[] = [];
  for (let page = 1; page <= 3; page++) {
    const res = await f(
      `https://api.github.com/user/repos?per_page=100&sort=pushed&page=${page}&affiliation=owner,collaborator,organization_member`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'alfred-coding-runner',
        },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) throw new Error(`GitHub refused the repository list (${res.status})`);
    const rows = (await res.json()) as Array<{
      full_name: string;
      private: boolean;
      default_branch: string;
      description: string | null;
      pushed_at: string | null;
    }>;
    out.push(
      ...rows.map((r) => ({
        repo: r.full_name,
        private: r.private,
        defaultBranch: r.default_branch,
        description: (r.description ?? '').slice(0, 200),
        pushedAt: r.pushed_at,
      })),
    );
    if (rows.length < 100) break;
  }
  return out;
}
