/** Longest delay setTimeout accepts (~24.8 days); a later due time is simply re-checked then. */
const MAX_DELAY = 2_147_000_000;
/**
 * Safety net: a consumer runs at least this often even if no wake-up and no due time arrives (a lost NOTIFY, a table
 * whose trigger is missing, a row changed by hand). Events stay the primary path; this only bounds the damage.
 */
export const RECONCILE_MS = 60_000;
/** Process-wide defaults (tests shorten them). */
export const wakeupDefaults = { reconcileMs: RECONCILE_MS };

export interface Wakeable {
  /** Something happened (a NOTIFY, an in-process write): run now. A wake during a run triggers one more run. */
  wake(): void;
  stop(): void;
}

/**
 * Event-driven work: `work` runs when woken and again exactly when the next thing it handles falls due (the time it
 * returns; null = nothing scheduled). Between those, at most `reconcileMs` passes before a reconciliation run, so a
 * missed wake-up costs at most that much latency. A failed run is retried after `retryMs`: an error is not an
 * event, and due work must not be lost to it. `work` must be idempotent: any run may find nothing to do.
 */
export function wakeable(
  work: () => Promise<Date | null | undefined>,
  onError: (e: unknown) => void,
  o: { retryMs?: number; reconcileMs?: number; now?: () => number } = {},
): Wakeable {
  const now = o.now ?? Date.now;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let again = false;
  let stopped = false;

  const arm = (at: number) => {
    clearTimeout(timer);
    // A due time already past means it could not be done just now: try again shortly, never spin.
    timer = setTimeout(run, Math.min(MAX_DELAY, Math.max(at - now(), at <= now() ? 1000 : 0)));
    timer.unref?.();
  };
  const run = async () => {
    if (stopped) return;
    if (running) return void (again = true);
    running = true;
    clearTimeout(timer);
    let next: Date | null | undefined;
    try {
      do {
        again = false;
        next = await work();
      } while (again && !stopped);
    } catch (e) {
      onError(e);
      next = new Date(now() + (o.retryMs ?? 30_000));
    } finally {
      running = false;
    }
    if (stopped) return;
    const reconcileAt = now() + (o.reconcileMs ?? wakeupDefaults.reconcileMs);
    arm(next ? Math.min(next.getTime(), reconcileAt) : reconcileAt);
  };

  return {
    wake: () => void run(),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** The earliest of several optional due times. */
export const earliest = (...ds: Array<Date | null | undefined>): Date | null =>
  ds.reduce<Date | null>((a, d) => (d && (!a || d < a) ? d : a), null);
