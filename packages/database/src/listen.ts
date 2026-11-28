import pg from 'pg';

/** Channels raised by the triggers in migration `wakeup_notify`. */
export const NOTIFY_OUTBOX = 'alfred_outbox';
export const NOTIFY_RUNS = 'alfred_runs';
/** Channels raised by the triggers in migration `event_wakeups`. */
export const NOTIFY_NOTIFICATIONS = 'alfred_notifications';
export const NOTIFY_OUTBOUND = 'alfred_outbound';
export const NOTIFY_SCHEDULE = 'alfred_schedule';

export type WakeChannel =
  | typeof NOTIFY_OUTBOX
  | typeof NOTIFY_RUNS
  | typeof NOTIFY_NOTIFICATIONS
  | typeof NOTIFY_OUTBOUND
  | typeof NOTIFY_SCHEDULE;

/**
 * The domain events and the channel that wakes their consumers (docs/EVENTS.md). The committed row IS the event:
 * durable, ordered by its own keys, carrying its correlation id. NOTIFY carries no payload; it only says "look now",
 * and every consumer re-reads with an idempotent claim, so a duplicate or lost wake-up never changes the outcome.
 */
export const DOMAIN_EVENTS = {
  'task.enqueued': NOTIFY_OUTBOX, // outbox_events insert (a run started, resumed or retried; LMS sync due)
  'run.status_changed': NOTIFY_RUNS, // agent_runs.status
  'approval.requested': NOTIFY_RUNS, // approvals insert
  'notification.created': NOTIFY_NOTIFICATIONS, // reminders, briefings, alerts from any process
  'whatsapp.outbound_queued': NOTIFY_OUTBOUND, // channel_outbound insert (tools, api)
  'whatsapp.outbound_settled': NOTIFY_OUTBOUND, // channel_outbound.status (sent / failed)
  'schedule.changed': NOTIFY_SCHEDULE, // automations, responsibilities, scheduled_emails
  'integration.updated': NOTIFY_SCHEDULE, // record_changes insert (LMS sync found something)
  'settings.changed': NOTIFY_SCHEDULE, // preferences, link state
} as const satisfies Record<string, WakeChannel>;

/**
 * LISTEN on Postgres channels with one dedicated connection, reconnecting after a failure. Nothing polls: on
 * (re)connect each channel fires once, so anything committed while disconnected is picked up then.
 */
export function listen(
  databaseUrl: string,
  channels: WakeChannel[],
  onNotify: (channel: WakeChannel) => void,
  onError?: (e: unknown) => void,
): { close(): Promise<void> } {
  for (const c of channels) if (!/^[a-z_]+$/.test(c)) throw new Error(`bad channel name ${c}`);
  let client: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  let closed = false;

  const reconnect = (c: pg.Client) => {
    if (closed || retry || (client && client !== c)) return;
    client = undefined;
    void c.end().catch(() => undefined);
    retry = setTimeout(() => {
      retry = undefined;
      void connect();
    }, 5000);
    retry.unref?.();
  };

  const connect = async () => {
    const c = new pg.Client({ connectionString: databaseUrl });
    c.on('notification', (n) => onNotify(n.channel as WakeChannel));
    c.on('error', (e) => {
      onError?.(e);
      reconnect(c);
    });
    c.on('end', () => reconnect(c));
    try {
      await c.connect();
      for (const ch of channels) await c.query(`LISTEN ${ch}`);
      if (closed) return void (await c.end().catch(() => undefined));
      client = c;
      for (const ch of channels) onNotify(ch);
    } catch (e) {
      onError?.(e);
      reconnect(c);
    }
  };
  void connect();

  return {
    async close() {
      closed = true;
      clearTimeout(retry);
      await client?.end().catch(() => undefined);
    },
  };
}

/**
 * One LISTEN connection shared by several consumers: `on` for components that react to every NOTIFY, `next` for a
 * request that must wait for another process (resolves on the next NOTIFY or at the timeout, whichever is first).
 * Call `next` BEFORE checking the state you wait for, so a NOTIFY in between is not missed.
 */
export function notifyHub(
  databaseUrl: string,
  channels: WakeChannel[],
  onError?: (e: unknown) => void,
) {
  const subs = new Map<WakeChannel, Set<() => void>>();
  const of = (ch: WakeChannel) => subs.get(ch) ?? subs.set(ch, new Set()).get(ch)!;
  const l = listen(databaseUrl, channels, (ch) => [...of(ch)].forEach((f) => f()), onError);
  return {
    on(ch: WakeChannel, f: () => void) {
      of(ch).add(f);
    },
    next(ch: WakeChannel, ms: number): Promise<void> {
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          of(ch).delete(done);
          resolve();
        };
        const t = setTimeout(done, ms);
        t.unref?.();
        of(ch).add(done);
      });
    },
    close: () => l.close(),
  };
}

/** Every wake-up trigger the consumers rely on (migrations wakeup_notify and event_wakeups). */
export const WAKEUP_TRIGGERS = [
  'outbox_events_notify',
  'agent_runs_notify',
  'approvals_notify',
  'notifications_notify',
  'channel_outbound_notify',
  'channel_outbound_status_notify',
  'automations_insert_notify',
  'automations_update_notify',
  'responsibilities_insert_notify',
  'responsibilities_update_notify',
  'scheduled_emails_insert_notify',
  'scheduled_emails_update_notify',
  'record_changes_notify',
  'settings_insert_notify',
  'settings_update_notify',
] as const;

/**
 * Startup self-check: wake-up triggers that are missing (dropped by hand, a half-applied migration). Without one, its
 * consumers still catch up through reconciliation, just up to a minute late, so this is logged loudly, not fatal.
 */
export async function missingWakeupTriggers(db: {
  $queryRaw: <T>(q: TemplateStringsArray, ...v: unknown[]) => Promise<T>;
}): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ tgname: string }>>`
    SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D'`;
  const have = new Set(rows.map((r) => r.tgname));
  return WAKEUP_TRIGGERS.filter((t) => !have.has(t));
}
