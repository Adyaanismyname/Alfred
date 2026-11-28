import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { earliest, wakeable } from './wakeups.js';

afterEach(() => vi.useRealTimers());

describe('wakeable', () => {
  it('runs on wake, exactly at the due time it returned, and otherwise only to reconcile', async () => {
    vi.useFakeTimers();
    let due: Date | null = null;
    const work = vi.fn(async () => due);
    const w = wakeable(work, () => undefined, { reconcileMs: 60_000 });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(work).toHaveBeenCalledTimes(0); // never started: never runs
    w.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(work).toHaveBeenCalledTimes(1); // nothing due, no event
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(2); // the safety net
    w.stop();
    work.mockClear();
    const w2 = wakeable(work, () => undefined, { reconcileMs: 60_000 });
    w2.wake();
    await vi.advanceTimersByTimeAsync(0);
    due = new Date(Date.now() + 5000);
    w2.wake();
    await vi.advanceTimersByTimeAsync(0);
    due = null;
    await vi.advanceTimersByTimeAsync(4999);
    expect(work).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(3); // the due time, not the reconciliation
    w2.stop();
  });

  it('coalesces wake-ups during a run into one more run, retries after an error, and stops', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    let calls = 0;
    const w = wakeable(
      async () => {
        calls++;
        if (calls === 1) await new Promise<void>((r) => (release = r));
        if (calls === 3) throw new Error('db down');
        return null;
      },
      () => undefined,
      { retryMs: 1000 },
    );
    w.wake();
    await vi.advanceTimersByTimeAsync(0);
    w.wake();
    w.wake();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2); // three wakes, two runs
    w.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3); // failed
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(4); // retried once
    w.stop();
    w.wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(4);
  });

  it('a due time already past is retried after a pause, never in a tight loop', async () => {
    vi.useFakeTimers();
    const work = vi.fn(async () => new Date(Date.now() - 1));
    const w = wakeable(work, () => undefined);
    w.wake();
    await vi.advanceTimersByTimeAsync(999);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it('earliest ignores missing times', () => {
    expect(earliest(null, undefined)).toBeNull();
    expect(earliest(new Date(5), null, new Date(3))).toEqual(new Date(3));
  });
});

describe('no polling', () => {
  // The harness is event-driven (docs/EVENTS.md): components are woken by NOTIFY or by a timer for a known due
  // time. A fixed-interval loop is only allowed where something is *emitted* on a clock, not waited for.
  const ALLOWED = new Set(['packages/task-engine/src/runner.ts']); // task heartbeat: the liveness signal itself
  const root = join(__dirname, '../../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) return f === 'node_modules' || f === 'dist' ? [] : files(p);
      return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
    });
  it('no source file runs a setInterval loop', () => {
    const scanned = ['apps', 'packages']
      .flatMap((d) => readdirSync(join(root, d)).map((x) => join(root, d, x, 'src')))
      .filter((d) => {
        try {
          return statSync(d).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap(files)
      .map((p) => p.slice(root.length + 1));
    expect(scanned).toContain('packages/task-engine/src/outbox.ts');
    const offenders = scanned.filter(
      (p) => !ALLOWED.has(p) && readFileSync(join(root, p), 'utf8').includes('setInterval('),
    );
    expect(offenders).toEqual([]);
  });
});
