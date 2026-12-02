import { REPO_RE } from '@alfred/contracts';
import type { CodingRunner } from '@alfred/integrations/coding';
import { ToolInputError } from '../define-tool.js';

export interface KnownRepo {
  repo: string;
  description: string;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const nameOf = (full: string) => full.slice(full.indexOf('/') + 1);
const bare = (full: string) => words(nameOf(full)).join('');

/**
 * Which known repositories a name means. `found` holds the matches of the best rule that matched at all: the full
 * name, then the repository name, then every word being a word of the name ("pulse" is in "AquaPulse"). `near` are
 * only suggestions and are never chosen automatically.
 */
export function matchRepo(requested: string, repos: KnownRepo[]) {
  const wanted = requested.trim().toLowerCase();
  const full = repos.filter((r) => r.repo.toLowerCase() === wanted);
  if (full.length || wanted.includes('/'))
    return { found: full, near: repos.filter((r) => bare(r.repo) === bare(wanted)) };
  const said = words(wanted);
  if (!said.length) return { found: [], near: [] };
  const named = repos.filter((r) => bare(r.repo) === said.join(''));
  const partly = repos.filter((r) => {
    const parts = words(nameOf(r.repo).replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
    return said.every((w) => parts.includes(w));
  });
  const near = repos.filter((r) =>
    said.every((w) => `${r.repo} ${r.description}`.toLowerCase().includes(w)),
  );
  return { found: named.length ? named : partly, near };
}

/**
 * The repository a coding task may start on, or a refusal that says what to do next. A name is only accepted when it
 * is one of the known repositories or the owner themself wrote it in full, and only after the runner (which clones)
 * confirms the remote answers. Any doubt starts nothing.
 */
export async function resolveRepo(o: {
  requested: string;
  base?: string;
  /** CODING_REPOS; empty = whatever the runner's token can see. */
  allowed: string[];
  runner: Pick<CodingRunner, 'repos' | 'check'>;
  /** Whether the owner's own messages contain this full name. */
  ownerNamed: (repo: string) => Promise<boolean>;
}): Promise<string> {
  const { base, allowed } = o;
  // a link means the repository it points at
  const requested = o.requested
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/(\.git)?\/*$/, '');
  const refuse = (code: string, message: string, candidates?: string[]): never => {
    throw new ToolInputError(`${message}. Nothing was started`, code, {
      ...(candidates ? { candidates: candidates.slice(0, 8) } : {}),
    });
  };
  const unverified = () =>
    refuse(
      'repository_unverified',
      'GitHub or the coding runner did not answer, so the repository could not be checked; try again shortly',
    );
  const known: KnownRepo[] = allowed.length
    ? allowed.map((repo) => ({ repo, description: '' }))
    : // bounded well inside the tool's timeout, so a slow listing is a definite "not started"
      await Promise.race([
        o.runner.repos().then((r) => r.repos),
        new Promise<never>((_, no) => setTimeout(no, 12_000).unref()),
      ]).catch(unverified);

  const { found, near } = matchRepo(requested, known);
  const names = (list: KnownRepo[]) => list.map((r) => r.repo);
  if (found.length > 1)
    refuse(
      'repository_ambiguous',
      `"${requested}" matches several repositories; ask the owner which one`,
      names(found),
    );
  let repo = found[0]?.repo;
  if (!repo) {
    if (!REPO_RE.test(requested))
      refuse(
        'repository_not_found',
        `no repository is called "${requested}"; use one of the candidates only if it is clearly meant, look with coding_status, or ask the owner`,
        names(near),
      );
    if (allowed.length)
      refuse(
        'repository_not_allowed',
        `${requested} is not one of the repositories Alfred may work on`,
        allowed,
      );
    if (!(await o.ownerNamed(requested)))
      refuse(
        'repository_not_confirmed',
        `${requested} is not one of the owner's repositories and the owner did not name it; pass just the project name, or ask the owner for the full name or link`,
        names(near),
      );
    repo = requested;
  }
  const check = await o.runner.check(repo, base).catch(unverified);
  if (!check.ok)
    refuse(
      check.reason === 'no_such_branch' ? 'branch_not_found' : 'repository_not_accessible',
      check.reason === 'no_such_branch'
        ? `branch "${base}" does not exist in ${repo}`
        : `${repo} does not exist or the coding runner's GitHub token cannot read it (the owner can widen CODING_GITHUB_READ_TOKEN to include it)`,
    );
  return repo;
}
