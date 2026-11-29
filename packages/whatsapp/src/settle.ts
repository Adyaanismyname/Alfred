import { wakeable, type PrismaClient, type Wakeable } from '@alfred/database';
import type { Logger } from '@alfred/observability';
import { describeApproval } from './approval-text.js';
import type { Outbox } from './outbox.js';

export interface SettleOptions {
  /** Run origins whose results are pushed to WhatsApp. Runs started through the maintenance API are not. */
  origins?: string[];
  voiceReplies?: 'off' | 'when_voice' | 'always';
  /** Only look at runs that changed recently; older ones were handled or are history. */
  lookbackMs?: number;
  /** For times shown in approval requests. */
  timezone?: string;
}

const FAIL_TEXT: Record<string, string> = {
  llm_timeout: 'the language model timed out',
  llm_server: 'the language model had a server error',
  llm_connection: 'I could not reach the language model',
  llm_bad_request: 'the model service rejected my request',
  llm_auth: "my model key isn't being accepted",
  llm_invalid_response: "the model sent back something I couldn't read",
  internal_error: 'I hit an internal error',
  timeout: 'it took too long',
};

/**
 * Turns what happened in the background into messages to the owner: the answer to a request, a request for
 * approval, a failure. Idempotent: every message has a deterministic key, so a restart or a repeated scan never
 * produces a duplicate, and nothing that happened is silently dropped.
 */
export class Settler {
  private w: Wakeable | undefined;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly outbox: Outbox,
    private readonly o: SettleOptions = {},
    private readonly log?: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async tick(): Promise<number> {
    return (await this.promptApprovals()) + (await this.reportRuns());
  }

  /** Every pending approval is shown to the owner exactly once; only a shown request can be answered with a bare "yes". */
  private async promptApprovals(): Promise<number> {
    const now = this.now();
    const fresh = await this.prisma.approval.findMany({
      where: { status: 'PENDING', promptedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });
    let n = 0;
    for (const a of fresh) {
      await this.outbox.enqueueText(
        `approval:${a.id}`,
        describeApproval(
          {
            tool: a.tool,
            account: a.account,
            args: a.args,
            preview: a.preview,
            expiresAt: a.expiresAt,
          },
          now,
          this.o.timezone,
        ),
        { kind: 'approval', refType: 'approval', refId: a.id },
      );
      // Marked as shown when it is queued; the outbox guarantees it is delivered in order.
      await this.prisma.approval.updateMany({
        where: { id: a.id, promptedAt: null },
        data: { promptedAt: now },
      });
      n++;
    }
    return n;
  }

  private async reportRuns(): Promise<number> {
    const since = new Date(this.now().getTime() - (this.o.lookbackMs ?? 48 * 3600_000));
    const runs = await this.prisma.agentRun.findMany({
      where: {
        origin: { in: this.o.origins ?? ['whatsapp', 'scheduler', 'system'] },
        status: { in: ['SUCCEEDED', 'FAILED', 'RECONCILIATION_REQUIRED'] },
        updatedAt: { gt: since },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    if (runs.length === 0) return 0;
    const keyOf = (r: { id: string; status: string }) => `run:${r.id}:${r.status}`;
    const done = new Set(
      (
        await this.prisma.channelOutbound.findMany({
          where: { dedupeKey: { in: runs.map(keyOf) } },
          select: { dedupeKey: true },
        })
      ).map((x) => x.dedupeKey),
    );
    let n = 0;
    for (const r of runs.reverse()) {
      if (done.has(keyOf(r))) continue;
      let text: string;
      if (r.status === 'SUCCEEDED') {
        const last = await this.prisma.message.findFirst({
          where: { runId: r.id, role: 'ASSISTANT' },
          orderBy: { seq: 'desc' },
          select: { content: true },
        });
        text = last?.content.trim() || 'Done.';
      } else if (r.status === 'RECONCILIATION_REQUIRED')
        text =
          "I started something but lost track of whether it actually went through, so I didn't try it again. Can you check and tell me?";
      else if (!r.limitHit && r.failureReason === 'llm_rate_limit')
        text =
          "Nothing's broken, the language model is just rate-limiting me, so I couldn't finish that. Ask me again in a bit.";
      else if (r.failureReason === 'stale')
        text =
          "I didn't get to one of your messages in time, so I skipped it rather than answer late. Ask me again if you still want it.";
      else {
        const why = r.limitHit
          ? 'I hit a safety limit before finishing'
          : (FAIL_TEXT[r.failureReason ?? ''] ??
            `something went wrong on my side: ${r.failureReason ?? 'unknown reason'}`);
        text = `Sorry, I hit a snag and couldn't finish that (${why}). Mind asking me again?`;
      }
      // "Ask me again" must never lead to doing something twice: say what had already gone through.
      const acted =
        r.status === 'FAILED'
          ? await this.prisma.toolCall.findMany({
              where: { runId: r.id, sideEffect: true, status: 'SUCCEEDED' },
              select: { tool: true },
            })
          : [];
      if (acted.length) {
        const ran = [...new Set(acted.map((a) => a.tool.replace(/_/g, ' ')))].join(', ');
        text = `I couldn't finish that, but this part already ran: ${ran}. Check it before asking me again, so it isn't done twice.`;
      }
      const spoken = await this.wantsVoice(r.id);
      await this.outbox.enqueueText(keyOf(r), text, {
        kind: r.origin === 'whatsapp' ? 'reply' : 'followup',
        refType: 'run',
        refId: r.id,
        asVoice: spoken,
      });
      n++;
    }
    if (n) this.log?.info({ n }, 'queued run results for delivery');
    return n;
  }

  private async wantsVoice(runId: string): Promise<boolean> {
    const mode = this.o.voiceReplies ?? 'off';
    if (mode === 'off') return false;
    if (mode === 'always') return true;
    return (await this.prisma.channelMessage.count({ where: { runId, viaVoice: true } })) > 0;
  }

  /** Scan now (a NOTIFY said a run or approval changed). A wake-up during a scan triggers one more scan. */
  wake(): void {
    this.w?.wake();
  }

  /** No polling: every run status change and new approval raises NOTIFY `alfred_runs`, which calls wake(). */
  start() {
    this.w = wakeable(
      async () => (await this.tick(), null),
      (e) => this.log?.error({ err: String(e) }, 'settle failed'),
    );
    this.w.wake();
  }
  stop() {
    this.w?.stop();
  }
}
