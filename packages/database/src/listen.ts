import pg from 'pg';

/** Channels raised by the triggers in migration `wakeup_notify`. */
export const NOTIFY_OUTBOX = 'alfred_outbox';
export const NOTIFY_RUNS = 'alfred_runs';

/**
 * LISTEN on Postgres channels with one dedicated connection, reconnecting after a failure. A missed notification
 * only costs latency: every caller keeps its poll as the fallback. On (re)connect each channel fires once so
 * anything committed while disconnected is picked up.
 */
export function listen(
  databaseUrl: string,
  channels: string[],
  onNotify: (channel: string) => void,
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
    c.on('notification', (n) => onNotify(n.channel));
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
