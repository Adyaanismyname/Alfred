import type {
  CodingChanges,
  CodingRepo,
  CodingRepoCheck,
  CodingStreamEvent,
  CodingTurnRequest,
} from '@alfred/contracts';

/** The isolated coding runner as Alfred sees it (fakes implement this in tests). */
export interface CodingRunner {
  /** One turn of work. Events stream until the turn ends; aborting `signal` stops Claude in the runner. */
  turn(req: CodingTurnRequest, signal: AbortSignal): AsyncIterable<CodingStreamEvent>;
  /** The files a task changed since its base, for publishing a branch. */
  changes(taskId: string): Promise<CodingChanges>;
  /** Repositories the runner's read-only token can see (empty with a note when it has none). */
  repos(): Promise<{ repos: CodingRepo[]; note?: string }>;
  /** Whether a clone would work. Throws when that cannot be found out. */
  check(repo: string, base?: string): Promise<CodingRepoCheck>;
  /** One file of a task's directory (for the owner). Throws CodingRunnerError with a readable message if refused. */
  file(taskId: string, path: string): Promise<{ path: string; data: Uint8Array }>;
}

export class CodingRunnerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class HttpCodingRunner implements CodingRunner {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  private headers() {
    return { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' };
  }

  async *turn(req: CodingTurnRequest, signal: AbortSignal): AsyncIterable<CodingStreamEvent> {
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/$/, '')}/v1/turn`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(req),
        signal,
      });
    } catch {
      if (signal.aborted) return;
      throw new CodingRunnerError('unavailable', 'the coding runner did not answer');
    }
    if (res.status === 429) {
      yield { type: 'error', code: 'busy', message: 'the coding runner is busy' };
      return;
    }
    if (!res.ok || !res.body) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      throw new CodingRunnerError(
        String(j.error ?? res.status),
        `the coding runner refused (${j.error ?? res.status})`,
      );
    }
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) yield JSON.parse(line) as CodingStreamEvent;
        }
      }
    } catch (e) {
      if (signal.aborted) return; // we stopped it: the caller knows why
      throw new CodingRunnerError('stream', `the coding runner connection broke (${String(e)})`);
    }
  }

  async repos(): Promise<{ repos: CodingRepo[]; note?: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/$/, '')}/v1/repos`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new CodingRunnerError('unavailable', 'the coding runner did not answer');
    }
    const j = (await res.json().catch(() => ({}))) as {
      repos?: CodingRepo[];
      note?: string;
      error?: string;
    };
    if (!res.ok) throw new CodingRunnerError('refused', String(j.error ?? res.status));
    return { repos: j.repos ?? [], note: j.note };
  }

  async check(repo: string, base?: string): Promise<CodingRepoCheck> {
    const q = new URLSearchParams({ repo, ...(base ? { base } : {}) });
    const res = await fetch(`${this.url.replace(/\/$/, '')}/v1/check?${q}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok)
      throw new CodingRunnerError('refused', `the repository check failed (${res.status})`);
    return (await res.json()) as CodingRepoCheck;
  }

  async file(taskId: string, path: string): Promise<{ path: string; data: Uint8Array }> {
    let res: Response;
    try {
      res = await fetch(
        `${this.url.replace(/\/$/, '')}/v1/tasks/${taskId}/file?${new URLSearchParams({ path })}`,
        { headers: this.headers(), signal: AbortSignal.timeout(60_000) },
      );
    } catch {
      throw new CodingRunnerError('unavailable', 'the coding runner did not answer');
    }
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      throw new CodingRunnerError('refused', String(j.error ?? res.status));
    }
    return {
      path: decodeURIComponent(res.headers.get('x-alfred-path') ?? path),
      data: new Uint8Array(await res.arrayBuffer()),
    };
  }

  async changes(taskId: string): Promise<CodingChanges> {
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/$/, '')}/v1/tasks/${taskId}/changes`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new CodingRunnerError('unavailable', 'the coding runner did not answer');
    }
    const j = (await res.json().catch(() => ({}))) as CodingChanges & { error?: string };
    if (!res.ok) throw new CodingRunnerError('refused', String(j.error ?? res.status));
    return j;
  }
}
