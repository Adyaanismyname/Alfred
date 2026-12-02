import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CODING_OUT_DIR,
  type CodingChange,
  type CodingChanges,
  type CodingDiffStat,
  type CodingOutput,
  type CodingRepoCheck,
} from '@alfred/contracts';

const MAX_DIFF = 400_000;
const MAX_CHANGE_BYTES = 20 * 1024 * 1024;
const MAX_CHANGED_FILES = 500;
/** The largest file handed to the owner (the artifact store's own limit). */
const MAX_DELIVERABLE = 25 * 1024 * 1024;
const MAX_OUTPUTS = 20;
/** Never committed or published: the owner's deliverables, and what a task installs to do its work. */
const EXCLUDE = `${CODING_OUT_DIR}/\nnode_modules/\n.venv/\n__pycache__/\n`;
const IDENT = ['-c', 'user.name=Claude (via Alfred)', '-c', 'user.email=claude@alfred.invalid'];

export class WorkspaceError extends Error {
  constructor(
    readonly code: 'repo' | 'disk_full',
    message: string,
  ) {
    super(message);
  }
}

interface Meta {
  /** null: a scratch task, a plain git directory with no remote. */
  repo: string | null;
  base: string;
  baseSha: string;
  branch: string;
}

interface GitOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra environment: how the credential is passed, so it is never in the arguments or an error message. */
  env?: Record<string, string>;
}

/** git without a shell, never prompting, with a timeout. Output as text, or as bytes for file contents. */
function run(args: string[], o: GitOptions & { raw?: boolean } = {}): Promise<string | Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: o.cwd,
        timeout: o.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: o.raw ? 'buffer' : 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          LANG: 'C.UTF-8',
          ...o.env,
        },
      },
      (err, stdout, stderr) => {
        const command = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c');
        if (err)
          reject(
            new WorkspaceError(
              'repo',
              // never err.message: it repeats the whole command line
              `git ${command} failed: ${String(stderr).trim().slice(0, 300) || `exit ${err.code ?? 'unknown'}`}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });
}
const git = (args: string[], o: GitOptions = {}) => run(args, o) as Promise<string>;
const gitRaw = (args: string[], o: { cwd?: string } = {}) =>
  run(args, { ...o, raw: true }) as Promise<Buffer>;

/**
 * One bare clone per repository and one git worktree per task, all under `root`. A task's branch lives only here
 * until the owner approves publishing it; this process has no credential that can push.
 */
export class Workspaces {
  constructor(
    private readonly o: {
      root: string;
      /** Clone URL for a repository (tests point it at local bare repos). */
      remote: (repo: string) => string;
      /** Read-only GitHub token for private repositories. Optional. */
      readToken?: string;
      maxDiskMb: number;
    },
  ) {}

  private mirror = (repo: string) => join(this.o.root, 'repos', `${repo.replace('/', '__')}.git`);
  dir = (taskId: string) => join(this.o.root, 'tasks', taskId);
  private metaFile = (taskId: string) => join(this.o.root, 'meta', `${taskId}.json`);

  /** The read token as one-off git configuration for github.com, passed in the environment. */
  private auth(): Record<string, string> {
    if (!this.o.readToken) return {};
    const basic = Buffer.from(`x-access-token:${this.o.readToken}`).toString('base64');
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    };
  }

  async meta(taskId: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(this.metaFile(taskId), 'utf8')) as Meta;
    } catch {
      return null;
    }
  }

  /** Whether a clone with the read token would work, asked of the remote without cloning anything. */
  async check(repo: string, base?: string): Promise<CodingRepoCheck> {
    let heads: string;
    try {
      heads = await git(
        ['ls-remote', '--heads', this.o.remote(repo), ...(base ? [`refs/heads/${base}`] : [])],
        { env: this.auth(), timeoutMs: 8000 },
      );
    } catch (e) {
      // a definite refusal; anything else (network, timeout) stays an error: unknown is not "no"
      const refused =
        /not found|does not appear to be a git repository|authentication failed|could not read username|returned error: 40[134]/i;
      if (refused.test(String(e))) return { ok: false, reason: 'not_accessible' };
      throw e;
    }
    return base && !heads.trim() ? { ok: false, reason: 'no_such_branch' } : { ok: true };
  }

  /** Refuse work before the disk fills up, rather than in the middle of a test run. */
  async checkDisk(): Promise<void> {
    await mkdir(this.o.root, { recursive: true });
    const s = await statfs(this.o.root);
    const freeMb = (s.bavail * s.bsize) / 1024 / 1024;
    const usedMb = Number(
      (
        await new Promise<string>((r) =>
          execFile('du', ['-sm', this.o.root], { timeout: 60_000 }, (_e, out) => r(String(out))),
        )
      ).split(/\s/)[0] ?? 0,
    );
    if (freeMb < 512 || usedMb > this.o.maxDiskMb)
      throw new WorkspaceError(
        'disk_full',
        `the coding workspace is full (${Math.round(usedMb)} MB used of ${this.o.maxDiskMb} MB, ${Math.round(freeMb)} MB free on disk)`,
      );
  }

  /** The task's worktree, created on its first turn from the latest `base` (default branch when null). */
  async prepare(
    taskId: string,
    repo: string | null,
    base: string | null | undefined,
    branch: string,
  ): Promise<Meta & { dir: string }> {
    const dir = this.dir(taskId);
    const known = await this.meta(taskId);
    if (known && existsSync(dir)) return { ...known, dir };
    if (known)
      throw new WorkspaceError('repo', 'this task’s workspace was cleaned up; start a new task');

    if (repo === null) return this.scratch(taskId, dir, branch);
    const mirror = this.mirror(repo);
    await mkdir(join(this.o.root, 'repos'), { recursive: true });
    if (!existsSync(mirror)) {
      await git(['clone', '--bare', '--quiet', this.o.remote(repo), mirror], {
        env: this.auth(),
        timeoutMs: 600_000,
      });
      // Remote branches go under refs/remotes, so fetching never touches the task branches in refs/heads.
      await git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
        cwd: mirror,
      });
    }
    await git(['fetch', '--quiet', '--prune', 'origin'], {
      cwd: mirror,
      env: this.auth(),
      timeoutMs: 600_000,
    });
    const name = base ?? (await git(['symbolic-ref', '--short', 'HEAD'], { cwd: mirror })).trim();
    await git(['check-ref-format', '--branch', name]);
    const baseSha = (
      await git(['rev-parse', '--verify', `refs/remotes/origin/${name}^{commit}`], {
        cwd: mirror,
      }).catch(() => {
        throw new WorkspaceError('repo', `branch "${name}" does not exist in ${repo}`);
      })
    ).trim();
    await mkdir(join(this.o.root, 'tasks'), { recursive: true });
    await mkdir(join(mirror, 'info'), { recursive: true });
    await writeFile(join(mirror, 'info', 'exclude'), EXCLUDE); // shared by every worktree of this mirror
    await git(['worktree', 'add', '--quiet', '-B', branch, dir, baseSha], { cwd: mirror });
    return this.remember(taskId, dir, { repo, base: name, baseSha, branch });
  }

  /** A task with no repository: an empty git directory, so commits, diffs and delivery work as for any task. */
  private async scratch(taskId: string, dir: string, branch: string) {
    await mkdir(dir, { recursive: true });
    await git(['init', '--quiet', '-b', 'main'], { cwd: dir });
    await mkdir(join(dir, '.git', 'info'), { recursive: true });
    await writeFile(join(dir, '.git', 'info', 'exclude'), EXCLUDE);
    await git([...IDENT, 'commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'Start'], {
      cwd: dir,
    });
    const baseSha = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
    await git(['checkout', '--quiet', '-B', branch], { cwd: dir });
    return this.remember(taskId, dir, { repo: null, base: 'main', baseSha, branch });
  }

  private async remember(taskId: string, dir: string, meta: Meta) {
    await mkdir(join(this.o.root, 'meta'), { recursive: true });
    await writeFile(this.metaFile(taskId), JSON.stringify(meta));
    return { ...meta, dir };
  }

  /** The files Claude left in the output folder (regular files only, no links), for the end-of-turn result. */
  async outputs(dir: string): Promise<CodingOutput[]> {
    const found: CodingOutput[] = [];
    const walk = async (rel: string, depth: number): Promise<void> => {
      for (const e of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
        if (found.length >= MAX_OUTPUTS) return;
        const p = join(rel, e.name);
        if (e.isDirectory() && depth < 4) await walk(p, depth + 1);
        else if (e.isFile())
          found.push({ path: p.split(sep).join('/'), sizeBytes: (await lstat(join(dir, p))).size });
      }
    };
    await walk(CODING_OUT_DIR, 0);
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * One file of a task, for the owner. The path is resolved through links and must stay inside the task directory
   * (so a link to the runner's own credentials or sessions leads nowhere); git's own files are never handed out.
   */
  async file(taskId: string, path: string): Promise<{ path: string; data: Buffer }> {
    const dir = this.dir(taskId);
    if (!(await this.meta(taskId)) || !existsSync(dir))
      throw new WorkspaceError('repo', 'no workspace for this task');
    if (!path || path.includes('\0') || isAbsolute(path))
      throw new WorkspaceError('repo', 'the path must be relative to the task directory');
    const root = await realpath(dir);
    const real = await realpath(join(root, path)).catch(() => {
      throw new WorkspaceError('repo', `no such file: ${path}`);
    });
    const within = relative(root, real);
    if (
      !within ||
      within.startsWith('..') ||
      isAbsolute(within) ||
      within.split(sep).includes('.git')
    )
      throw new WorkspaceError('repo', `${path} is not a file of this task`);
    const st = await stat(real);
    if (!st.isFile()) throw new WorkspaceError('repo', `${path} is not a file`);
    if (st.size > MAX_DELIVERABLE)
      throw new WorkspaceError('repo', `${path} is over the ${MAX_DELIVERABLE / 1048576} MB limit`);
    return { path: within.split(sep).join('/'), data: await readFile(real) };
  }

  /** Commit whatever Claude left in the worktree, so the diff and a later pull request are exact. */
  async commit(dir: string, message: string): Promise<string> {
    if ((await git(['status', '--porcelain'], { cwd: dir })).trim()) {
      await git(['add', '-A'], { cwd: dir });
      await git(
        [
          ...IDENT,
          'commit',
          '--quiet',
          '--no-verify',
          '-m',
          message.slice(0, 2000) || 'Changes by Claude',
        ],
        { cwd: dir },
      );
    }
    return (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
  }

  async diff(
    dir: string,
    baseSha: string,
  ): Promise<{ stat: CodingDiffStat; diff: string; truncated: boolean }> {
    const numstat = await git(['diff', '--numstat', '--no-renames', baseSha, 'HEAD'], {
      cwd: dir,
    });
    const list = numstat
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [a, d, ...p] = l.split('\t');
        return { path: p.join('\t'), insertions: Number(a) || 0, deletions: Number(d) || 0 };
      });
    const full = await git(['diff', '--no-renames', '--no-color', baseSha, 'HEAD'], { cwd: dir });
    return {
      stat: {
        files: list.length,
        insertions: list.reduce((s, x) => s + x.insertions, 0),
        deletions: list.reduce((s, x) => s + x.deletions, 0),
        list,
      },
      diff: full.slice(0, MAX_DIFF),
      truncated: full.length > MAX_DIFF,
    };
  }

  /** Every file changed since baseSha, with its content, for publishing through the GitHub API. */
  async changes(taskId: string): Promise<CodingChanges> {
    const meta = await this.meta(taskId);
    const dir = this.dir(taskId);
    if (!meta || !existsSync(dir)) throw new WorkspaceError('repo', 'no workspace for this task');
    const headSha = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
    const names = (
      await git(['diff', '--name-status', '--no-renames', '-z', meta.baseSha, 'HEAD'], {
        cwd: dir,
      })
    ).split('\0');
    const changes: CodingChange[] = [];
    let bytes = 0;
    for (let i = 0; i + 1 < names.length; i += 2) {
      const status = names[i]!;
      const path = names[i + 1]!;
      if (status === 'D') {
        changes.push({ path, deleted: true });
        continue;
      }
      const [mode] = (await git(['ls-tree', 'HEAD', '--', path], { cwd: dir })).split(' ');
      if (mode !== '100644' && mode !== '100755' && mode !== '120000')
        throw new WorkspaceError('repo', `cannot publish ${path} (git mode ${mode})`);
      const content = await gitRaw(['show', `HEAD:${path}`], { cwd: dir });
      bytes += content.length;
      if (bytes > MAX_CHANGE_BYTES || changes.length >= MAX_CHANGED_FILES)
        throw new WorkspaceError('repo', 'the change is too large to publish (20 MB / 500 files)');
      changes.push({ path, mode, content: content.toString('base64') });
    }
    return { base: meta.base, baseSha: meta.baseSha, branch: meta.branch, headSha, changes };
  }

  /** Drop worktrees (and their Claude sessions) untouched for `days`. The running task is never touched. */
  async cleanup(days: number, keep: string, sessionsRoot: string): Promise<number> {
    const tasks = join(this.o.root, 'tasks');
    if (!existsSync(tasks)) return 0;
    let removed = 0;
    for (const id of await readdir(tasks)) {
      if (id === keep) continue;
      const dir = join(tasks, id);
      const age = Date.now() - (await stat(dir)).mtimeMs;
      if (age < days * 86_400_000) continue;
      const meta = await this.meta(id);
      if (meta?.repo)
        await git(['worktree', 'remove', '--force', dir], { cwd: this.mirror(meta.repo) }).catch(
          () => undefined,
        );
      await rm(dir, { recursive: true, force: true });
      await rm(this.metaFile(id), { force: true });
      // Claude Code keeps a session under projects/<cwd with every non-alphanumeric character as "-">.
      await rm(join(sessionsRoot, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-')), {
        recursive: true,
        force: true,
      });
      removed++;
    }
    return removed;
  }
}
