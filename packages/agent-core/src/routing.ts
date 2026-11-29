export interface EscalationSignals {
  /** Consecutive invalid / duplicate / malformed tool calls. */
  strikes: number;
  /** Tool calls that executed but failed. */
  toolFailures: number;
}

/** Returns the reason to escalate, or undefined to stay on the current model. */
export function escalationReason(s: EscalationSignals): string | undefined {
  if (s.strikes >= 2) return 'repeated invalid or duplicate tool calls';
  if (s.toolFailures >= 2) return 'repeated tool failures';
  return undefined;
}
