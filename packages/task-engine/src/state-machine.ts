import type { TaskStatus } from '@alfred/database';

/**
 * Allowed task transitions. Everything else is a bug and is refused.
 * Terminal states (SUCCEEDED, CANCELLED) never change. FAILED / TIMED_OUT can be manually re-queued.
 */
const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  CREATED: ['QUEUED', 'CANCELLED'],
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: [
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'WAITING_APPROVAL',
    'WAITING_AUTH',
    'RECONCILIATION_REQUIRED',
    'QUEUED', // retry / stale recovery
  ],
  WAITING_APPROVAL: ['QUEUED', 'CANCELLED', 'TIMED_OUT'],
  WAITING_AUTH: ['QUEUED', 'CANCELLED'],
  RECONCILIATION_REQUIRED: ['QUEUED', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  FAILED: ['QUEUED'],
  TIMED_OUT: ['QUEUED'],
  SUCCEEDED: [],
  CANCELLED: [],
};

export const canTransition = (from: TaskStatus, to: TaskStatus) => TRANSITIONS[from].includes(to);

/** States from which no further automatic progress happens (dependents may be released/cancelled). */
export const TERMINAL_FAILURE: readonly TaskStatus[] = ['FAILED', 'CANCELLED', 'TIMED_OUT'];

export class InvalidTransitionError extends Error {
  constructor(from: TaskStatus, to: TaskStatus) {
    super(`invalid task transition ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

/** Retry delay: bounded exponential backoff with jitter. `attempt` is 1 for the first retry. */
export function backoffMs(
  attempt: number,
  o: { baseMs?: number; maxMs?: number; random?: () => number } = {},
): number {
  const base = o.baseMs ?? 2_000;
  const max = o.maxMs ?? 5 * 60_000;
  const raw = Math.min(max, base * 2 ** (attempt - 1));
  return Math.round(raw * (0.5 + (o.random ?? Math.random)() / 2));
}
