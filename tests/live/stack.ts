import type { AddressInfo } from 'node:net';
import { AgentLimits } from '@alfred/contracts';
import type { PrismaClient } from '@alfred/database';
import type { GatewayTool, ToolCallRequest, ToolCallResult, ToolGateway } from '@alfred/agent-core';
import type { LlmProvider } from '@alfred/llm-provider';
import {
  AccountService,
  ArtifactStore,
  CredentialCipher,
  NotificationService,
} from '@alfred/integrations';
import { GmailApi, type GoogleOAuthService } from '@alfred/integrations/google';
import { McpToolClient } from '@alfred/mcp-client';
import { ConversationService, MemoryService } from '@alfred/memory';
import { createLogger } from '@alfred/observability';
import { DefaultPermissionEngine, defaultRegistry } from '@alfred/permissions';
import {
  ApprovalService,
  CHAT_PERSONA,
  CHAT_PERSONA_LEGACY,
  CHAT_STYLE,
  CHAT_STYLE_LEGACY,
  createAgentRunHandler,
  RunService,
  TaskService,
} from '@alfred/task-engine';
import { createLms } from '../../apps/mcp-server/src/lms-setup.js';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';
import { PROGRAMS } from '@alfred/cli';
import { CliRegistry } from '../../apps/mcp-server/src/cli/registry.js';
import { FakeGhRunner } from '../helpers/fake-gh-runner.js';
import { FakeGmail, ME } from '../helpers/fake-gmail.js';
import type { FakeMoodle } from '../helpers/fake-moodle.js';
import { ORIGIN, PASSWORD, USERNAME } from '../helpers/fake-moodle.js';
import { randomBytes } from 'node:crypto';
import { describeApproval, matchApprovalIntent } from '../../packages/whatsapp/src/index.js';
import { toolSelectorEnv } from '@alfred/config';
import { createToolSelection } from '../../apps/agent-worker/src/jev.js';
import type { Variant } from './variants.js';

function liveSelector() {
  const selection = createToolSelection(
    toolSelectorEnv.parse({
      TOOL_SELECTOR: 'on',
      TOOL_SELECTOR_ALLOW_PRIVATE_DATA: 'true',
      OPENCODE_API_KEY: process.env.OPENCODE_API_KEY || undefined,
      TOOL_SELECTOR_MODEL: process.env.TOOL_SELECTOR_MODEL || undefined,
    }),
    createLogger({ service: 'eval', level: 'warn' }),
  );
  if (!selection)
    throw new Error(
      'this variant needs OPENCODE_API_KEY and a TOOL_SELECTOR_MODEL ending in -free',
    );
  return selection;
}

export const TZ = 'Asia/Karachi';
const SECRET = 'e'.repeat(40);
const TOKEN = 't'.repeat(40);

export interface TurnRecord {
  user: string;
  /** What the owner would have seen on WhatsApp (answer, or the approval request). */
  reply: string | null;
  runStatus: string;
  failure?: string;
  toolCalls: Array<{ tool: string; args: unknown; status: string; outcome: string | null }>;
  pending: Array<{ tool: string; args: unknown }>;
  /** Plain-text of every tool result in this turn (for grounding checks). */
  toolResults: string[];
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  llmMs: number;
  retries: number;
  /** Calls spent finding tools: use_tools, plus calls to a tool that was not loaded. */
  discoverySteps: number;
  /** Time spent waiting for rate limits and retries. */
  waitedMs: number;
  /** Calls and tokens by the provider that answered, and Cloudflare neurons charged. */
  providers: Record<string, { calls: number; tokens: number }>;
  neurons: number;
  /** Shadow mode: what the old heuristic checks would have rejected this turn's reply for. */
  checkerFlags: string[];
  turnMs: number;
  /** Who decided: the model, or the approval matcher (a yes/no answered a pending request). */
  decidedBy: 'model' | 'approval-matcher';
  cachedInputTokens?: number;
  /** Model calls the provider refused or failed. */
  rejections?: number;
  /** Waiting the evaluation itself added to stay under the per-minute limit. */
  pacedMs?: number;
  /** What the tool selector did for this turn's run, in variants that have one. */
  selection?: {
    tools: string[];
    latencyMs: number;
    failure?: string;
    costUsd?: number;
    billingSource?: string;
    inputTokens?: number;
  };
}

/** Wraps the real MCP client: hides tools for a variant and can make a tool fail N times (fault injection). */
class FaultyGateway implements ToolGateway {
  constructor(
    private readonly inner: ToolGateway,
    private readonly hide: Set<string>,
    readonly faults: Map<string, number>,
  ) {}
  async listTools(): Promise<GatewayTool[]> {
    return (await this.inner.listTools()).filter((t) => !this.hide.has(t.name));
  }
  async callTool(req: ToolCallRequest): Promise<ToolCallResult> {
    const left = this.faults.get(req.name) ?? 0;
    if (left > 0) {
      this.faults.set(req.name, left - 1);
      return { isError: true, data: { error: 'internal_error', message: 'the tool failed' } };
    }
    return this.inner.callTool(req);
  }
}

export interface StackOptions {
  llm: LlmProvider;
  variant: Variant;
  prisma: PrismaClient;
  /** Retries are counted by wrapping the provider; pass the same callback to RetryingProvider. */
  onRetry?: () => void;
  /** Connect a synthetic Moodle LMS (already synced when the scenario starts). */
  lms?: FakeMoodle;
  /** Connect the CLI tools to a stand-in runner (real gh documentation, canned output for repo o/r). */
  cli?: boolean;
  /** Connect Gmail to an in-memory mailbox (nothing leaves the process). */
  gmail?: boolean;
  /** Connect Claude Code delegation for repo me/demo; tasks are queued and never run. */
  coding?: boolean;
}

/** The production path, minus the WhatsApp transport: real MCP tools, real database, real handler, real history. */
export class Stack {
  /** The synthetic mailbox, when the scenario has one: its setup puts mail in it. */
  gmail?: FakeGmail;

  private constructor(
    readonly prisma: PrismaClient,
    readonly runs: RunService,
    readonly approvals: ApprovalService,
    readonly memories: MemoryService,
    private readonly handler: ReturnType<typeof createAgentRunHandler>,
    private readonly gateway: FaultyGateway,
    private readonly close: () => Promise<void>,
    private readonly retries: { n: number },
  ) {}

  static async create(o: StackOptions): Promise<Stack> {
    const { prisma, variant } = o;
    await prisma.setting.upsert({
      where: { key: 'whatsapp.link' },
      create: { key: 'whatsapp.link', value: { state: 'ready' } },
      update: { value: { state: 'ready' } },
    });
    const memories = new MemoryService(prisma);
    const m = o.lms;
    const lms = m
      ? await createLms(
          prisma,
          {
            LMS_ENABLED: true,
            LMS_BASE_URL: ORIGIN,
            LMS_USERNAME: USERNAME,
            LMS_PASSWORD: PASSWORD,
            LMS_SYNC_INTERVAL_MINUTES: 30,
            CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
          },
          {
            timezone: TZ,
            log: createLogger({ service: 'eval', level: 'silent' }),
            fetch: (...a) => m.fetch(...a),
          },
        )
      : undefined;
    if (lms) await lms.sync.run();
    let cli: Parameters<typeof createMcpHttpServer>[0]['cli'];
    if (o.cli) {
      const runner = new FakeGhRunner();
      const registry = new CliRegistry(prisma, runner, PROGRAMS);
      await registry.syncAll();
      cli = { prisma, registry, runner, programs: PROGRAMS, allowWrites: true };
    }
    const artifacts = new ArtifactStore(prisma);
    const mail = o.gmail ? new FakeGmail() : undefined;
    let google: Parameters<typeof createMcpHttpServer>[0]['google'];
    if (mail) {
      await prisma.integrationAccount.create({
        data: {
          provider: 'GOOGLE',
          label: ME,
          externalId: 'sub-1',
          scopes: [],
          config: { features: ['gmail_read', 'gmail_compose'] },
        },
      });
      google = {
        tools: {
          prisma,
          accounts: new AccountService(
            prisma,
            CredentialCipher.fromEnv(randomBytes(32).toString('base64')),
          ),
          gmail: () => new GmailApi(async () => 'token', { fetch: (...a) => mail.fetch(...a) }),
          timezone: TZ,
          notifications: new NotificationService(prisma),
          artifacts,
        },
        oauth: {} as GoogleOAuthService,
      };
    }
    const coding = o.coding
      ? {
          prisma,
          tasks: new TaskService(prisma),
          // only the repository check is reached: the allowed repositories are listed here
          runner: { check: async () => ({ ok: true }) } as never,
          repos: ['me/demo'],
          timezone: TZ,
        }
      : undefined;
    const srv = createMcpHttpServer({
      authToken: TOKEN,
      approvalSecret: SECRET,
      allowedHosts: ['127.0.0.1'],
      defaultTimezone: TZ,
      log: createLogger({ service: 'eval', level: 'silent' }),
      demoTools: false,
      memory: { memory: memories },
      assistant: {
        prisma,
        timezone: TZ,
        thirdParty: { dailyLimit: 50 },
        artifacts,
      },
      lms,
      cli,
      google,
      coding,
    });
    const port = await new Promise<number>((r) =>
      srv.http.listen(0, '127.0.0.1', () => r((srv.http.address() as AddressInfo).port)),
    );
    const client = new McpToolClient({
      url: `http://127.0.0.1:${port}/mcp`,
      token: TOKEN,
      toolCacheMs: 0,
    });
    const gateway = new FaultyGateway(client, new Set(variant.hideTools ?? []), new Map());
    // Stand-in for the WhatsApp gateway process: hands third-party messages over so the send tool can report "sent".
    const pump = setInterval(() => {
      void prisma.channelOutbound
        .updateMany({
          where: { status: 'PENDING', recipient: { not: null } },
          data: { status: 'SENT', sentAt: new Date(), providerMessageId: 'eval' },
        })
        .catch(() => undefined);
    }, 100);

    const tasks = new TaskService(prisma);
    const approvals = new ApprovalService(prisma, tasks, { secret: SECRET });
    const retries = { n: 0 };
    const handler = createAgentRunHandler({
      prisma,
      llm: o.llm,
      tools: gateway,
      approvals,
      registry: defaultRegistry,
      permissions: new DefaultPermissionEngine(defaultRegistry, SECRET),
      limits: AgentLimits.parse({
        maxIterations: 12,
        maxToolCalls: 24,
        maxCostUsd: 100,
        // waiting out the provider's limits must not count against the run
        maxDurationMs: 3_600_000,
      }),
      conversations: new ConversationService(prisma),
      memories,
      timezone: TZ,
      selection: variant.selector ? liveSelector() : undefined,
      persona: variant.prompt === 'legacy' ? CHAT_PERSONA_LEGACY : CHAT_PERSONA,
      styleNote: variant.prompt === 'legacy' ? CHAT_STYLE_LEGACY : CHAT_STYLE,
      architecture: {
        shadowChecks: true,
        toolMode: variant.toolMode,
        recentActions: variant.recentActions,
        reasoningEffort: variant.reasoningEffort,
        toolCacheTokens: variant.toolCacheTokens ?? 0,
        references: variant.references ?? false,
      },
    });
    const stack = new Stack(
      prisma,
      new RunService(prisma, tasks),
      approvals,
      memories,
      handler,
      gateway,
      async () => {
        clearInterval(pump);
        await client.close();
        await srv.close();
      },
      retries,
    );
    stack.gmail = mail;
    return stack;
  }

  /** Make `tool` fail for its next `times` calls. */
  failNext(tool: string, times = 1) {
    this.gateway.faults.set(tool, times);
  }

  async shutdown() {
    await this.close();
  }

  private async runHandler(runId: string) {
    const task = await this.prisma.task.findFirstOrThrow({ where: { runId } });
    return this.handler.run({
      task,
      attempt: 1,
      signal: new AbortController().signal,
      event: async () => undefined,
    });
  }

  /** One owner message, processed exactly as the WhatsApp channel would: an answer to a pending request, or a new run. */
  async say(text: string): Promise<TurnRecord> {
    const t0 = Date.now();
    const since = new Date(t0 - 1);
    const pendingNow = await this.prisma.approval.findMany({
      where: { status: 'PENDING', promptedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
    });
    const intent = pendingNow.length ? matchApprovalIntent(text) : null;
    let runId: string;
    let decidedBy: TurnRecord['decidedBy'] = 'model';
    if (intent && pendingNow.length === 1) {
      decidedBy = 'approval-matcher';
      const a = pendingNow[0]!;
      await this.approvals.decide(a.id, intent.decision, 'whatsapp');
      runId = a.runId;
    } else {
      const r = await this.runs.start({ message: text, origin: 'whatsapp', profile: 'chat' });
      runId = r.runId;
    }
    const outcome = await this.runHandler(runId);

    let reply: string | null = null;
    let failure: string | undefined;
    if (outcome.status === 'succeeded') {
      reply =
        (
          await this.prisma.message.findFirst({
            where: { runId, role: 'ASSISTANT' },
            orderBy: { seq: 'desc' },
          })
        )?.content ?? null;
    } else if (outcome.status === 'waiting_approval') {
      const fresh = await this.prisma.approval.findMany({
        where: { runId, status: 'PENDING', promptedAt: null },
      });
      reply = fresh
        .map((a) =>
          describeApproval({
            tool: a.tool,
            account: a.account,
            args: a.args,
            preview: a.preview,
            expiresAt: a.expiresAt,
          }),
        )
        .join('\n\n');
      await this.prisma.approval.updateMany({
        where: { runId, promptedAt: null },
        data: { promptedAt: new Date() },
      });
    } else if (outcome.status === 'failed') failure = outcome.error;

    const calls = await this.prisma.toolCall.findMany({
      where: { runId, createdAt: { gt: since } },
      orderBy: { createdAt: 'asc' },
    });
    const pending = await this.prisma.approval.findMany({ where: { runId, status: 'PENDING' } });
    const usage = await this.prisma.modelUsage.findMany({ where: { runId, at: { gt: since } } });
    const toolMsgs = await this.prisma.runMessage.findMany({ where: { runId, role: 'tool' } });
    const events = await this.prisma.taskEvent.findMany({
      where: { type: 'agent.llm', at: { gt: since } },
    });
    const tools = await this.prisma.taskEvent.findMany({
      where: { type: { in: ['agent.tool.requested', 'agent.tool.denied'] }, at: { gt: since } },
    });
    const discoverySteps = tools.filter((e) => {
      const d = e.data as { tool?: string; reason?: string } | null;
      return e.type === 'agent.tool.requested'
        ? d?.tool === 'use_tools' || d?.tool === 'find_tools'
        : /not loaded/.test(d?.reason ?? '');
    }).length;
    const checks = await this.prisma.taskEvent.findMany({
      where: { type: 'agent.answer.checked', at: { gt: since } },
    });
    const run = await this.prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
    // a failed selection runs as the catalog would: say so, or the comparison would be misread
    const selection = (run.toolSelection ?? undefined) as TurnRecord['selection'];
    const failed = selection?.failure;
    if (failed) console.warn(`tool selection failed, this turn used the catalog: ${failed}`);
    const providers: TurnRecord['providers'] = {};
    for (const u of usage) {
      const p = (providers[u.provider] ??= { calls: 0, tokens: 0 });
      p.calls++;
      p.tokens += u.inputTokens + u.outputTokens;
    }
    return {
      user: text,
      reply,
      providers,
      neurons: events.reduce(
        (n, e) => n + ((e.data as { neurons?: number } | null)?.neurons ?? 0),
        0,
      ),
      runStatus: run.status,
      failure,
      toolCalls: calls.map((c) => ({
        tool: c.tool,
        args: c.args,
        status: c.status,
        outcome: c.outcome,
      })),
      pending: pending.map((p) => ({ tool: p.tool, args: p.args })),
      toolResults: toolMsgs.map((m) => m.content ?? ''),
      llmCalls: usage.length,
      inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0),
      outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0),
      llmMs: usage.reduce((n, u) => n + u.latencyMs, 0),
      retries:
        events.reduce(
          (n, e) => n + Math.max(0, ((e.data as { attempts?: number } | null)?.attempts ?? 1) - 1),
          0,
        ) + this.retries.n,
      discoverySteps,
      waitedMs: events.reduce(
        (n, e) => n + ((e.data as { waitedMs?: number } | null)?.waitedMs ?? 0),
        0,
      ),
      checkerFlags: checks.flatMap(
        (c) => (c.data as { violations?: string[] } | null)?.violations ?? [],
      ),
      turnMs: Date.now() - t0,
      decidedBy,
      cachedInputTokens: events.reduce(
        (n, e) => n + ((e.data as { cachedInputTokens?: number } | null)?.cachedInputTokens ?? 0),
        0,
      ),
      rejections: await this.prisma.taskEvent.count({
        where: { type: 'agent.llm.failed', at: { gt: since } },
      }),
      selection: selection && {
        tools: selection.tools,
        latencyMs: selection.latencyMs,
        failure: selection.failure,
        costUsd: selection.costUsd,
        billingSource: selection.billingSource,
        inputTokens: selection.inputTokens,
      },
    };
  }
}
