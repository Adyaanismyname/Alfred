import type { LlmMessage } from '@alfred/llm-provider';

/** Areas in which the agent must never state facts without tool evidence. */
export type Domain = 'email' | 'academic' | 'calendar' | 'coding';

const PREFIX: Array<[string, Domain]> = [
  ['gmail_', 'email'],
  ['lms_', 'academic'],
  ['calendar_', 'calendar'],
  ['coding_', 'coding'],
  // What a command printed. Not cli_list / cli_search / cli_help: those return manuals, not the owner's data.
  ['cli_execute', 'coding'],
  ['cli_read_output', 'coding'],
];
export const domainOfTool = (tool: string): Domain | null =>
  PREFIX.find(([p]) => tool.startsWith(p))?.[1] ?? null;

export type Verification = {
  status: 'verified' | 'failed' | 'unavailable' | 'not_required';
  tool?: string;
  detail?: string;
};

export interface Evidence {
  /** `E1`, `E2`, ...: one per executed call. */
  id: string;
  tool: string;
  toolCallId: string;
  /** When the data was fetched (ISO, UTC). Fixed by code, never by the model. */
  retrievedAt: string;
  /** The tool call completed and returned schema-valid data. */
  ok: boolean;
  /** Short reason when `ok` is false (shown to the reader, not secret). */
  failure?: string;
  /** External side effect (needs approval + verification). */
  sideEffect: boolean;
  /** Any non-read-only tool (internal writes such as creating a draft included). */
  write: boolean;
  verification: Verification;
  /** Source says its own data may be out of date (e.g. LMS sync older than the freshness window). */
  stale: boolean;
  /** Serialised result and arguments, used only by the shadow checks; capped. */
  text: string;
  domain: Domain | null;
  /** What was asked for and what came back, for the confirmation of an action. */
  args?: unknown;
  result?: unknown;
  /** The call completed but its data says the operation itself failed (`ok: false`, e.g. a command exit code). */
  reportedFailure: boolean;
}

const TEXT_CAP = 30_000;

/** A freshness marker anywhere a tool puts it: `{stale:true}` or `{freshness:{stale:true}}`. */
export function isStale(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as { stale?: unknown; freshness?: { stale?: unknown } };
  return d.stale === true || d.freshness?.stale === true;
}

/** Array lengths anywhere inside `data`: counts like "3 emails" are supported by the list that was returned. */
export function arrayLengths(data: unknown, out = new Set<number>(), depth = 0): Set<number> {
  if (depth > 6 || data === null || typeof data !== 'object') return out;
  if (Array.isArray(data)) {
    out.add(data.length);
    for (const x of data.slice(0, 200)) arrayLengths(x, out, depth + 1);
  } else for (const v of Object.values(data)) arrayLengths(v, out, depth + 1);
  return out;
}

export class EvidenceLedger {
  private items: Evidence[] = [];
  private lengths = new Set<number>();
  private counter = 0;

  get all(): readonly Evidence[] {
    return this.items;
  }
  get(id: string): Evidence | undefined {
    return this.items.find((e) => e.id === id);
  }
  get successful(): Evidence[] {
    return this.items.filter((e) => e.ok);
  }
  /** Executed calls that did not produce usable data: never allowed to disappear silently. */
  get failures(): Evidence[] {
    return this.items.filter((e) => !e.ok);
  }
  get sideEffects(): Evidence[] {
    return this.items.filter((e) => e.sideEffect);
  }
  /** Reserves the next id. Monotonic, so tool calls running in parallel never share one. */
  nextId(): string {
    return `E${++this.counter}`;
  }

  add(
    e: Omit<Evidence, 'id' | 'text' | 'domain' | 'write' | 'result' | 'reportedFailure'> & {
      data: unknown;
      write?: boolean;
      id?: string;
    },
  ): Evidence {
    let text = '';
    try {
      text = (typeof e.data === 'string' ? e.data : JSON.stringify(e.data ?? null)).slice(
        0,
        TEXT_CAP,
      );
      // What was asked for is as much a fact as what came back (e.g. the title of an event that was created).
      if (e.args !== undefined) text += '\n' + JSON.stringify(e.args).slice(0, 4000);
    } catch {
      /* unserialisable data supports nothing */
    }
    const { data, id, write, ...rest } = e;
    const num = id ? Number(id.slice(1)) : NaN;
    if (Number.isFinite(num)) this.counter = Math.max(this.counter, num);
    // A command that ran and exited with an error reports it as data (`ok: false`): it proves nothing.
    const reportedFailure = (data as { ok?: unknown } | null)?.ok === false;
    const ev: Evidence = {
      ...rest,
      write: write ?? e.sideEffect,
      id: id ?? this.nextId(),
      text,
      domain: reportedFailure ? null : domainOfTool(e.tool),
      result: data,
      reportedFailure,
    };
    this.items.push(ev);
    if (ev.ok) arrayLengths(data, this.lengths);
    return ev;
  }

  /** Everything the answer may legitimately quote numbers from. */
  corpus(ids?: string[]): { text: string; lengths: Set<number> } {
    const pick = ids ? this.successful.filter((e) => ids.includes(e.id)) : this.successful;
    return { text: pick.map((e) => e.text).join('\n'), lengths: this.lengths };
  }

  /**
   * Rebuild from persisted messages, so a run resumed after an approval or a crash still knows what it has
   * already verified. Only information the harness itself wrote (the tool-message envelope) is trusted.
   */
  static rebuild(messages: LlmMessage[]): EvidenceLedger {
    const ledger = new EvidenceLedger();
    for (const m of messages) {
      if (m.role !== 'tool') continue;
      let env: Record<string, unknown>;
      try {
        env = JSON.parse(m.content) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof env.evidence !== 'string' || typeof env.tool !== 'string') continue;
      const ok = env.outcome === 'ok';
      ledger.add({
        id: env.evidence,
        tool: env.tool,
        toolCallId: m.toolCallId,
        retrievedAt:
          typeof env.retrievedAt === 'string' ? env.retrievedAt : new Date(0).toISOString(),
        ok,
        failure: ok
          ? undefined
          : String((env.result as { error?: unknown } | undefined)?.error ?? env.outcome),
        sideEffect: env.sideEffect === true,
        write: env.write === true || env.sideEffect === true,
        args: env.args,
        verification: (env.verification as Verification | undefined) ?? { status: 'not_required' },
        stale: env.stale === true,
        data: env.result,
      });
    }
    return ledger;
  }
}
