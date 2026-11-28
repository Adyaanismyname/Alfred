import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliProgramSpec } from './types.js';

export interface RunOptions {
  timeoutMs: number;
  /** stdout cap; the process is killed once it is exceeded. */
  maxBytes: number;
  /** Values for the spec's credentialEnv (taken from the runner's own environment). */
  credentials: Record<string, string | undefined>;
  /** Tests only: run a stand-in instead of spec.binary. */
  binary?: string;
  tmpRoot?: string;
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  durationMs: number;
}

const STDERR_CAP = 64 * 1024;

/** Scrubs credential values and credential-shaped strings from text that may reach the model, logs or storage. */
export function redact(text: string, secrets: string[], patterns: RegExp[]): string {
  let t = text;
  for (const s of secrets) if (s && s.length >= 8) t = t.split(s).join('[REDACTED]');
  for (const p of patterns)
    t = t.replace(
      new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g'),
      '[REDACTED]',
    );
  return t;
}

/**
 * Runs the program with an argument array: no shell, an empty per-run home, a fixed environment plus only its own
 * credentials, stdin closed, the whole process group killed on timeout or when output exceeds the cap.
 */
export async function runProgram(
  spec: CliProgramSpec,
  argv: string[],
  o: RunOptions,
): Promise<RunResult> {
  const home = await mkdtemp(join(o.tmpRoot ?? tmpdir(), `cli-${spec.name}-`));
  const started = Date.now();
  try {
    for (const d of ['config', 'data', 'state', 'cache']) await mkdir(join(home, d));
    const creds = Object.fromEntries(
      spec.credentialEnv.flatMap((k) => (o.credentials[k] ? [[k, o.credentials[k]!]] : [])),
    );
    const child = spawn(o.binary ?? spec.binary, argv, {
      cwd: home,
      env: { ...spec.env(home), ...creds },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group, so a timeout kills everything it started
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    child.stdout.on('data', (b: Buffer) => {
      outBytes += b.length;
      const room = o.maxBytes - (outBytes - b.length);
      if (room > 0) out.push(room >= b.length ? b : b.subarray(0, room));
      if (outBytes > o.maxBytes && !truncated) {
        truncated = true;
        kill();
      }
    });
    child.stderr.on('data', (b: Buffer) => {
      errBytes += b.length;
      if (errBytes - b.length < STDERR_CAP)
        err.push(b.subarray(0, STDERR_CAP - (errBytes - b.length)));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    const [exitCode, signal] = await new Promise<[number | null, string | null]>((resolve) => {
      child.on('error', () => resolve([null, 'spawn_failed']));
      child.on('close', (code, sig) => resolve([code, sig]));
    });
    clearTimeout(timer);
    const secrets = Object.values(creds);
    const clean = (b: Buffer[]) =>
      redact(Buffer.concat(b).toString('utf8'), secrets, spec.secretPatterns);
    return {
      exitCode,
      signal,
      timedOut,
      stdout: clean(out),
      stderr: clean(err),
      stdoutBytes: outBytes,
      stderrBytes: errBytes,
      truncated,
      durationMs: Date.now() - started,
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** At most `max` runs at once and `queue` waiting; beyond that callers are refused instead of piling up. */
export class Limiter {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(
    private readonly max: number,
    private readonly queue: number,
  ) {}
  async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiting.length >= this.queue) throw new Error('busy');
      await new Promise<void>((r) => this.waiting.push(r));
    }
    this.active++;
    try {
      return await f();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}
