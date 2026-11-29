import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * Stand-ins for Claude Code in tests. They speak the Agent SDK's message shapes (system init, assistant tool_use,
 * user tool_result, result) and really edit files in the checkout, but no model and no network is involved.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });

/** A local bare repository standing in for github.com/<repo>, with one commit on `main`. */
export function fakeOrigin(
  files: Record<string, string> = {
    'README.md': '# demo\n',
    'src/app.ts': 'export const x = 1;\n',
  },
) {
  const root = mkdtempSync(join(tmpdir(), 'origin-'));
  const work = join(root, 'work');
  execFileSync('mkdir', ['-p', work]);
  git(work, 'init', '-q', '-b', 'main');
  for (const [p, c] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', join(work, p, '..')]);
    writeFileSync(join(work, p), c);
  }
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const bare = join(root, 'origin.git');
  git(root, 'clone', '-q', '--bare', work, bare);
  return { bare, root, sha: git(work, 'rev-parse', 'HEAD').trim() };
}

export interface ScriptedTurn {
  /** Files to write in the checkout (relative paths). */
  write?: Record<string, string>;
  /** Shell commands "run": [command, ok]. */
  commands?: Array<[string, boolean]>;
  report?: {
    summary: string;
    tests: Array<{ command: string; passed: boolean }>;
    remainingIssues: string[];
  };
  subtype?: 'success' | 'error_max_turns' | 'error_max_budget_usd' | 'error_during_execution';
  isError?: boolean;
  assistantError?: string;
  /** Resolve this before finishing the turn (to test work arriving mid-turn, cancellation...). */
  hold?: Promise<void>;
  costUsd?: number;
}

export interface SeenCall {
  prompt: string;
  options: Options;
}

/** A `query()` replacement that plays one scripted turn per call, in order. */
export function scriptedQuery(turns: ScriptedTurn[], seen: SeenCall[] = []) {
  let n = 0;
  const fn = ({ prompt, options }: { prompt: string; options?: Options }) => {
    const t = turns[n++] ?? {
      report: { summary: 'nothing to do', tests: [], remainingIssues: [] },
    };
    seen.push({ prompt, options: options! });
    const session = options?.resume ?? `session-${n}`;
    const signal = options?.abortController?.signal;
    async function* gen(): AsyncGenerator<SDKMessage> {
      yield { type: 'system', subtype: 'init', session_id: session } as never;
      for (const [p, c] of Object.entries(t.write ?? {})) {
        execFileSync('mkdir', ['-p', join(options!.cwd!, p, '..')]);
        writeFileSync(join(options!.cwd!, p), c);
        yield {
          type: 'assistant',
          session_id: session,
          message: {
            content: [{ type: 'tool_use', id: `w-${p}`, name: 'Write', input: { file_path: p } }],
          },
        } as never;
      }
      let i = 0;
      for (const [command, ok] of t.commands ?? []) {
        const id = `b-${i++}`;
        yield {
          type: 'assistant',
          session_id: session,
          message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
        } as never;
        yield {
          type: 'user',
          session_id: session,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: id, is_error: !ok }],
          },
        } as never;
      }
      if (t.assistantError)
        yield {
          type: 'assistant',
          session_id: session,
          error: t.assistantError,
          message: { content: [{ type: 'text', text: 'Invalid API key' }] },
        } as never;
      if (t.hold)
        await Promise.race([
          t.hold,
          new Promise((_, rej) =>
            signal?.addEventListener('abort', () => rej(new Error('aborted'))),
          ),
        ]);
      if (signal?.aborted) throw new Error('aborted');
      const subtype = t.subtype ?? 'success';
      yield {
        type: 'result',
        subtype,
        session_id: session,
        is_error: t.isError ?? subtype !== 'success',
        num_turns: 7,
        duration_ms: 90_000,
        duration_api_ms: 60_000,
        total_cost_usd: t.costUsd ?? 0.25,
        usage: {
          input_tokens: 1000,
          output_tokens: 300,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 0,
        },
        result: t.isError ? 'Invalid API key · Please run /login' : 'done',
        structured_output: t.report,
        errors: subtype === 'success' ? undefined : ['boom'],
        permission_denials: [],
      } as never;
      // like the real SDK (0.3.332): an error result is followed by a throw
      if (t.isError ?? subtype !== 'success')
        throw new Error('Claude Code returned an error result: Invalid API key');
    }
    return gen();
  };
  return fn as never;
}
