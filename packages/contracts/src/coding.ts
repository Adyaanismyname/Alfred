/**
 * The private protocol between Alfred and the isolated coding-runner (docs/CODING.md). Plain data only: the runner
 * holds the Claude credential, Alfred holds everything else, and neither side trusts the other's text.
 */

/** OWNER/REPO on github.com. */
export const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** Whether the runner could clone a repository, asked of the remote before a task is queued. */
export type CodingRepoCheck =
  { ok: true } | { ok: false; reason: 'not_accessible' | 'no_such_branch' };
/**
 * Where Claude puts finished documents for the owner, inside the task directory. Never committed (git-excluded), so a
 * repository task's diff stays clean; the runner lists what is there at the end of each turn.
 */
export const CODING_OUT_DIR = '.alfred-out';
/** Most files one delivery carries (WhatsApp sends them one by one). */
export const CODING_MAX_DELIVERY = 10;
/** Branches Alfred creates for a task; nothing else is ever written. */
export const TASK_BRANCH_RE = /^claude\/[a-z0-9-]{1,60}$/;

export interface CodingTurnRequest {
  taskId: string;
  /** OWNER/REPO, or null: a scratch task in an empty directory (a document, a script, research; no repository). */
  repo: string | null;
  /** Branch to start from on the first turn; the repository's default branch when omitted. */
  base?: string | null;
  branch: string;
  /** Resume this Claude Code session (every turn after the first). */
  sessionId?: string | null;
  prompt: string;
  budgetUsd: number;
  maxTurns: number;
}

/** What Claude reports at the end of a turn (structured output). Claims, until checked against the record. */
export interface CodingReport {
  summary: string;
  tests: Array<{ command: string; passed: boolean }>;
  remainingIssues: string[];
}

export interface CodingDiffStat {
  files: number;
  insertions: number;
  deletions: number;
  list: Array<{ path: string; insertions: number; deletions: number }>;
}

/** A file Claude left in the task's output folder. */
export interface CodingOutput {
  /** Relative to the task directory. */
  path: string;
  sizeBytes: number;
}

export type CodingErrorKind = 'auth' | 'billing' | 'rate_limit' | 'other';

export interface CodingTurnResult {
  type: 'result';
  /** success | the turn or budget limit stopped it | it failed */
  outcome: 'success' | 'max_turns' | 'max_budget' | 'error';
  error: string | null;
  errorKind: CodingErrorKind | null;
  sessionId: string | null;
  report: CodingReport | null;
  /** Claude's final message when there is no structured report. */
  text: string | null;
  /** Every shell command Claude ran this turn and whether it succeeded: the execution record, not Claude's claim. */
  commands: Array<{ command: string; ok: boolean }>;
  usage: {
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    turns: number;
    durationMs: number;
  };
  diffStat: CodingDiffStat;
  diff: string;
  diffTruncated: boolean;
  headSha: string;
  /** Files in the output folder at the end of the turn (absent in results stored before this existed). */
  outputs?: CodingOutput[];
}

/** One line of the runner's NDJSON stream for a turn. */
export type CodingStreamEvent =
  | { type: 'workspace'; base: string; baseSha: string; branch: string }
  | { type: 'session'; sessionId: string }
  | { type: 'progress'; tool: string; detail: string }
  | CodingTurnResult
  | {
      type: 'error';
      code: 'busy' | 'disk_full' | 'repo' | 'bad_request' | 'internal';
      message: string;
    };

/** A changed file relative to baseSha, for publishing a branch through the GitHub API. */
export type CodingChange =
  | { path: string; mode: '100644' | '100755' | '120000'; content: string /* base64 */ }
  | { path: string; deleted: true };

export interface CodingChanges {
  base: string;
  baseSha: string;
  branch: string;
  headSha: string;
  changes: CodingChange[];
}

/** A repository the coding runner's read-only token can see (for finding "my portfolio repo" by name). */
export interface CodingRepo {
  repo: string;
  private: boolean;
  defaultBranch: string;
  description: string;
  pushedAt: string | null;
}
