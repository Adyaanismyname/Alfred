import type { Operation, RunResult } from '@alfred/cli';

export interface ProgramInfo {
  name: string;
  version: string | null;
  credential: boolean;
  writes: boolean;
}
export type ExecResult = RunResult & { command: string; operation: Operation };

/** The isolated runner as seen from mcp-server. A refusal carries the runner's reason. */
export interface CliRunner {
  programs(): Promise<ProgramInfo[]>;
  /** The program's full reference, or one command's --help. */
  docs(program: string, command?: string): Promise<RunResult>;
  exec(
    program: string,
    args: string[],
    o: { timeoutMs: number; maxBytes: number },
  ): Promise<ExecResult>;
}

export class CliRunnerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class HttpCliRunner implements CliRunner {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  private async call<T>(path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/$/, '')}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs + 5000),
      });
    } catch {
      throw new CliRunnerError('unavailable', 'the CLI runner did not answer');
    }
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok)
      throw new CliRunnerError(
        String(j.error ?? res.status),
        String(
          j.reason ??
            (res.status === 429
              ? 'the CLI runner is busy; try again shortly'
              : (j.error ?? 'refused')),
        ),
      );
    return j as T;
  }

  async programs() {
    return (await this.call<{ programs: ProgramInfo[] }>('/v1/programs')).programs;
  }
  docs(program: string, command?: string) {
    return this.call<RunResult>('/v1/docs', { program, command, timeoutMs: 30_000 });
  }
  exec(program: string, args: string[], o: { timeoutMs: number; maxBytes: number }) {
    return this.call<ExecResult>('/v1/exec', { program, args, ...o }, o.timeoutMs);
  }
}
