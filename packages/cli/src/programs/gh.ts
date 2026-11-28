import { parseCobraHelp, parseMarkdownReference } from '../docs.js';
import type { CliProgramSpec, Operation, ParsedArgs } from '../types.js';

const R: Operation = 'read';
const W: Operation = 'write';

/**
 * Allowed gh commands. Anything not listed is refused, including `auth`, `alias`, `extension`, `config`, `secret`,
 * `codespace`, `ssh-key`, `gpg-key`, `browse`, clones, downloads/uploads (local files) and `gh api` writes.
 * Writes run only through cli_execute_write: owner approval of the exact arguments, and CLI_GITHUB_WRITE=true.
 */
const COMMANDS: Record<string, Operation> = {
  api: R, // GET only, see check()
  status: R,
  'repo view': R,
  'repo list': R,
  'issue list': R,
  'issue view': R,
  'issue status': R,
  'pr list': R,
  'pr view': R,
  'pr diff': R,
  'pr checks': R,
  'pr status': R,
  'release list': R,
  'release view': R,
  'run list': R,
  'run view': R,
  'workflow list': R,
  'workflow view': R,
  'search code': R,
  'search commits': R,
  'search issues': R,
  'search prs': R,
  'search repos': R,
  'label list': R,
  'cache list': R,
  'org list': R,
  'ruleset list': R,
  'ruleset view': R,
  'ruleset check': R,
  'gist list': R,
  'gist view': R,
  'project list': R,
  'project view': R,
  'project item-list': R,
  'project field-list': R,

  'issue create': W,
  'issue comment': W,
  'issue close': W,
  'issue reopen': W,
  'issue edit': W,
  'issue lock': W,
  'issue unlock': W,
  'issue pin': W,
  'issue unpin': W,
  'pr create': W,
  'pr comment': W,
  'pr close': W,
  'pr reopen': W,
  'pr edit': W,
  'pr merge': W,
  'pr ready': W,
  'pr review': W,
  'pr update-branch': W,
  'pr lock': W,
  'pr unlock': W,
  'label create': W,
  'label edit': W,
  'release create': W,
  'release edit': W,
  'run rerun': W,
  'run cancel': W,
  'workflow run': W,
  'workflow enable': W,
  'workflow disable': W,
  'cache delete': W,
};

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** gh api: what may accompany a read. -f/-F/--input/--method other than GET would make it a write. */
const API_FLAGS = new Set([
  '--jq',
  '--template',
  '--paginate',
  '--slurp',
  '--cache',
  '--include',
  '--silent',
  '--preview',
  '--header',
  '--method',
  '--help',
]);

function check(command: string, a: ParsedArgs): string | null {
  for (const f of a.flags)
    if (f.name === '--repo' && (typeof f.value !== 'string' || !REPO.test(f.value)))
      return '--repo must be OWNER/REPO on github.com';
  for (const p of a.positionals)
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p) && !p.startsWith('https://github.com/'))
      return 'only https://github.com/ URLs are allowed';
  if (command === 'api') {
    for (const f of a.flags) {
      if (!API_FLAGS.has(f.name)) return `gh api is read-only here: ${f.name} is not allowed`;
      if (f.name === '--method' && String(f.value).toUpperCase() !== 'GET')
        return 'gh api is read-only here: only --method GET';
      if (f.name === '--header' && !/^accept:/i.test(String(f.value)))
        return 'gh api: only an Accept header may be set';
    }
    if (a.flags.some((f) => f.name === '--help')) return null;
    if (a.positionals.length !== 1)
      return 'gh api takes exactly one endpoint, e.g. repos/OWNER/REPO';
    const e = a.positionals[0]!;
    if (/^\/?graphql\b/i.test(e))
      return 'gh api graphql is not allowed (it can write); use a REST endpoint';
    if (e.includes('://') || e.startsWith('//') || !/^\/?[\w.~\-/{}?&=%,:+@]+$/.test(e))
      return 'gh api endpoint must be a REST path like repos/OWNER/REPO/pulls';
  }
  if (command === 'release create' && a.positionals.length > 1)
    return 'release assets are files on disk and cannot be uploaded from here';
  return null;
}

export const gh: CliProgramSpec = {
  name: 'gh',
  binary: '/usr/local/bin/gh',
  description:
    'GitHub CLI: repositories, code search, issues, pull requests (diffs, checks), releases, GitHub Actions runs and logs, REST API reads.',
  useCases: {
    api: 'GitHub REST API read any endpoint repository contents files source code README commits branches tags contributors',
    repo: 'repository details description README default branch stars forks topics languages list my repositories',
    issue: 'issues bugs feature requests tickets comments labels assignees open closed',
    pr: 'pull requests PR code review diff changes merge status CI checks reviewers comments',
    release: 'releases versions tags changelog release notes assets latest version',
    run: 'GitHub Actions CI build workflow runs jobs logs failed failing failure why did the build fail test errors',
    workflow: 'GitHub Actions workflows CI pipelines definitions trigger dispatch enable disable',
    search: 'search across GitHub code repositories issues pull requests commits',
    label: 'labels issue tags categories',
    cache: 'GitHub Actions caches',
    org: 'organizations I belong to',
    ruleset: 'branch protection rulesets rules',
    gist: 'gists snippets',
    project: 'GitHub Projects boards items fields',
    status: 'notifications assigned issues review requests mentions overview across repositories',
  },
  credentialEnv: ['GH_TOKEN'],
  env: (home) => ({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    // Fresh, empty config per run: no aliases, no extensions, no stored login, no default host.
    GH_CONFIG_DIR: `${home}/config`,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_DATA_HOME: `${home}/data`,
    XDG_STATE_HOME: `${home}/state`,
    XDG_CACHE_HOME: `${home}/cache`,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    NO_COLOR: '1',
    CLICOLOR: '0',
    GH_PAGER: 'cat',
    PAGER: 'cat',
    BROWSER: 'false',
    GH_BROWSER: 'false',
    EDITOR: 'false',
    GH_EDITOR: 'false',
    GIT_TERMINAL_PROMPT: '0',
    LANG: 'C.UTF-8',
    TZ: 'UTC',
  }),
  versionArgs: ['--version'],
  parseVersion: (out) => /gh version (\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null,
  referenceArgs: ['help', 'reference'],
  parseReference: (out) => parseMarkdownReference('gh', out),
  helpArgs: (command) => [...command.split(' '), '--help'],
  parseHelp: (_c, out) => parseCobraHelp(out),
  commands: COMMANDS,
  deniedFlags: [
    '--web', // opens a browser
    '--editor', // opens an editor
    '--body-file', // reads a local file
    '--notes-file',
    '--input',
    '--recover',
    '--template-file',
    '--hostname', // another host
    '--admin', // bypasses branch protection on merge
  ],
  inheritedFlags: [
    { long: '--repo', short: '-R', takesValue: true },
    { long: '--help', takesValue: false },
  ],
  check,
  secretPatterns: [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
};
