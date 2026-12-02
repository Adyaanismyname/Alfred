import {
  Prisma,
  wakeable,
  type Notification,
  type PrismaClient,
  type Wakeable,
} from '@alfred/database';
import { addDays, localDate, partsInZone, zonedToUtc } from './time.js';

export interface NotificationPrefs {
  /** Local-time window in which non-urgent notifications are deferred (not dropped). May wrap midnight. */
  quietHours?: { start: string; end: string };
  timezone?: string;
  /** Notification kinds the user does not want at all (stored as SUPPRESSED, never delivered). */
  disabledKinds?: string[];
}

export interface NewNotification {
  kind: string;
  /** Stable identity of the underlying fact. The same key never notifies twice. */
  dedupeKey: string;
  title: string;
  body: string;
  data?: Prisma.InputJsonValue;
  /** Urgent notifications ignore quiet hours. */
  urgent?: boolean;
}

const PREF_KEY = 'notifications';
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** When does the quiet window containing `now` end? undefined if `now` is not in quiet hours. */
export function quietUntil(
  now: Date,
  prefs: NotificationPrefs,
  defaultTz: string,
): Date | undefined {
  const q = prefs.quietHours;
  if (!q) return undefined;
  const tz = prefs.timezone ?? defaultTz;
  const [sh, sm] = q.start.split(':').map(Number) as [number, number];
  const [eh, em] = q.end.split(':').map(Number) as [number, number];
  const p = partsInZone(now, tz);
  const cur = p.hour * 60 + p.minute;
  const s = sh * 60 + sm;
  const e = eh * 60 + em;
  const inside = s <= e ? cur >= s && cur < e : cur >= s || cur < e;
  if (!inside) return undefined;
  const today = localDate(now, tz);
  // Window that wraps midnight and we are before midnight: it ends tomorrow.
  const endDay = s > e && cur >= s ? addDays(today, 1) : today;
  const [y, m, d] = endDay.split('-').map(Number) as [number, number, number];
  return zonedToUtc({ year: y, month: m, day: d, hour: eh, minute: em }, tz);
}

export class NotificationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly o: { defaultTimezone?: string; now?: () => Date } = {},
  ) {}

  async prefs(): Promise<NotificationPrefs> {
    const s = await this.prisma.setting.findUnique({
      where: { key: PREF_KEY },
    });
    return (s?.value as NotificationPrefs | undefined) ?? {};
  }

  async setPrefs(prefs: NotificationPrefs) {
    await this.prisma.setting.upsert({
      where: { key: PREF_KEY },
      create: { key: PREF_KEY, value: prefs as Prisma.InputJsonValue },
      update: { value: prefs as Prisma.InputJsonValue },
    });
  }

  /** Idempotent per dedupeKey. Returns `created: false` when this fact was already announced. */
  async notify(n: NewNotification): Promise<{ notification: Notification; created: boolean }> {
    const existing = await this.prisma.notification.findUnique({
      where: { dedupeKey: n.dedupeKey },
    });
    if (existing) return { notification: existing, created: false };
    const prefs = await this.prefs();
    const now = this.o.now?.() ?? new Date();
    const suppressed = prefs.disabledKinds?.includes(n.kind) === true;
    const until = n.urgent
      ? undefined
      : quietUntil(now, prefs, this.o.defaultTimezone ?? 'Asia/Karachi');
    try {
      const notification = await this.prisma.notification.create({
        data: {
          kind: n.kind,
          dedupeKey: n.dedupeKey,
          title: clip(n.title, 120),
          body: clip(n.body, 1500),
          data: n.data,
          status: suppressed ? 'SUPPRESSED' : 'PENDING',
          availableAt: until ?? now,
        },
      });
      return { notification, created: true };
    } catch (e) {
      // Two workers announced the same fact concurrently: the unique key made one of them lose.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return {
          notification: await this.prisma.notification.findUniqueOrThrow({
            where: { dedupeKey: n.dedupeKey },
          }),
          created: false,
        };
      }
      throw e;
    }
  }

  async list(f: { status?: Notification['status']; unreadOnly?: boolean; limit?: number } = {}) {
    return this.prisma.notification.findMany({
      where: { status: f.status, ...(f.unreadOnly ? { readAt: null } : {}) },
      orderBy: { createdAt: 'desc' },
      take: Math.min(f.limit ?? 25, 100),
    });
  }

  async markRead(id: string): Promise<boolean> {
    return (
      (
        await this.prisma.notification.updateMany({
          where: { id, readAt: null },
          data: { readAt: new Date() },
        })
      ).count === 1
    );
  }
}

/**
 * A coding notice must not overtake the reply that announces its task: it is held while a run that started or steered
 * a coding task is still working, or has ended with its reply not yet queued. Never longer than 15 minutes.
 * shortcut: any such run holds any coding notice (single owner); tie notices to their run if that ever delays one.
 */
const HELD = Prisma.sql`(
  n.kind = 'coding' AND n."createdAt" > now() - interval '15 minutes' AND EXISTS (
    SELECT 1 FROM tool_calls c JOIN agent_runs r ON r.id = c."runId"
    WHERE c.tool IN ('coding_start', 'coding_message') AND c."createdAt" > now() - interval '1 day'
      AND (r.status IN ('QUEUED', 'RUNNING') OR (
        r.status IN ('SUCCEEDED', 'FAILED', 'RECONCILIATION_REQUIRED')
        AND r.origin IN ('whatsapp', 'scheduler', 'system')
        AND r."updatedAt" > now() - interval '15 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM channel_outbound o WHERE o."dedupeKey" IN (
            'run:' || r.id::text || ':' || r.status::text,
            'run:' || r.id::text || ':' || r.status::text || '#1'))))))`;

export interface NotificationChannel {
  readonly name: string;
  send(n: { id: string; kind: string; title: string; body: string; data: unknown }): Promise<void>;
}

/**
 * Delivers PENDING notifications through the configured channels (WhatsApp is the planned channel). With no channel
 * configured nothing is delivered; notifications stay available through the API.
 */
export class NotificationDispatcher {
  private w: Wakeable | undefined;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly channels: NotificationChannel[],
    private readonly o: {
      maxAttempts?: number;
      batch?: number;
      onError?: (msg: string, ctx?: Record<string, unknown>) => void;
    } = {},
  ) {}

  async tick(): Promise<number> {
    if (this.channels.length === 0) return 0;
    const max = this.o.maxAttempts ?? 5;
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT n.id::text AS id FROM notifications n
        WHERE n.status = 'PENDING' AND n."availableAt" <= now() AND NOT ${HELD}
        ORDER BY n."availableAt" LIMIT ${this.o.batch ?? 20}
        FOR UPDATE OF n SKIP LOCKED`;
      let delivered = 0;
      for (const { id } of rows) {
        const n = await tx.notification.findUniqueOrThrow({ where: { id } });
        const ok: string[] = [];
        let lastError = '';
        for (const ch of this.channels) {
          try {
            await ch.send({ id: n.id, kind: n.kind, title: n.title, body: n.body, data: n.data });
            ok.push(ch.name);
          } catch (e) {
            lastError = `${ch.name}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
          }
        }
        if (ok.length) {
          await tx.notification.update({
            where: { id },
            data: {
              status: 'DELIVERED',
              channel: ok.join(','),
              deliveredAt: new Date(),
              attempts: { increment: 1 },
            },
          });
          delivered++;
        } else {
          const attempts = n.attempts + 1;
          this.o.onError?.('notification delivery failed', { id, attempts });
          await tx.notification.update({
            where: { id },
            data: {
              attempts,
              lastError,
              status: attempts >= max ? 'FAILED' : 'PENDING',
              availableAt: new Date(Date.now() + Math.min(600_000, 5000 * 2 ** attempts)),
            },
          });
        }
      }
      return delivered;
    });
  }

  /**
   * When the next pending notification may go out (quiet hours, retry backoff, the end of a hold), or null. A held
   * one is normally released earlier by wake(), when the reply it waits for is queued.
   */
  async nextDueAt(): Promise<Date | null> {
    const [row] = await this.prisma.$queryRaw<Array<{ at: Date | null }>>`
      SELECT min(CASE WHEN ${HELD}
                 THEN greatest(n."availableAt", n."createdAt" + interval '15 minutes')
                 ELSE n."availableAt" END) AS at
      FROM notifications n WHERE n.status = 'PENDING'`;
    return row?.at ?? null;
  }

  /** A notification was created, or a reply one may be waiting for was queued. */
  wake() {
    this.w?.wake();
  }

  /** No polling: runs on wake() and when the next deferred notification falls due. */
  start() {
    this.w = wakeable(
      async () => {
        while ((await this.tick()) >= (this.o.batch ?? 20));
        return this.channels.length ? this.nextDueAt() : null;
      },
      (e) => this.o.onError?.('dispatcher tick failed', { err: String(e) }),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
  }
}
