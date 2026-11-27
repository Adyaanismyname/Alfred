import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { APPROVAL_META_KEY, CORRELATION_META_KEY, IDEMPOTENCY_META_KEY } from '@alfred/contracts';
import {
  ToolGatewayError,
  type GatewayTool,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from '@alfred/agent-core';

export interface McpToolClientOptions {
  url: string;
  token: string;
  /** Connect/handshake timeout. */
  connectTimeoutMs?: number;
  /** How long a tool list is cached before re-fetching. */
  toolCacheMs?: number;
  clientName?: string;
  onWarn?: (msg: string, ctx?: Record<string, unknown>) => void;
}

/**
 * Translate an MCP tool's input schema into a function-calling parameters object.
 * Returns undefined when the schema cannot be expressed as a plain object schema.
 */
export function toFunctionParameters(inputSchema: unknown): Record<string, unknown> | undefined {
  if (!inputSchema || typeof inputSchema !== 'object') return undefined;
  const { $schema: _drop, ...rest } = inputSchema as Record<string, unknown>;
  if (rest.type !== 'object') return undefined;
  if (['anyOf', 'oneOf', 'allOf', 'not'].some((k) => k in rest)) return undefined; // not portable to every provider
  return { ...rest, properties: rest.properties ?? {} };
}

export class McpToolClient implements ToolGateway {
  private client: Client | undefined;
  private connecting: Promise<Client> | undefined;
  private cache: { at: number; tools: GatewayTool[] } | undefined;

  constructor(private readonly o: McpToolClientOptions) {}

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= (async () => {
      const c = new Client({ name: this.o.clientName ?? 'alfred-agent', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(new URL(this.o.url), {
        requestInit: { headers: { Authorization: `Bearer ${this.o.token}` } },
      });
      c.onclose = () => {
        if (this.client === c) {
          this.client = undefined;
          this.cache = undefined;
        }
      };
      await c.connect(transport, { timeout: this.o.connectTimeoutMs ?? 10_000 });
      this.client = c;
      return c;
    })().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private normalize(e: unknown, signal?: AbortSignal): ToolGatewayError {
    if (e instanceof ToolGatewayError) return e;
    if (signal?.aborted) return new ToolGatewayError('cancelled', 'cancelled', { cause: e });
    if (e instanceof SdkError) {
      if (e.code === SdkErrorCode.RequestTimeout)
        return new ToolGatewayError('request timed out', 'timeout', { cause: e });
      if (
        [
          SdkErrorCode.ConnectionClosed,
          SdkErrorCode.SendFailed,
          SdkErrorCode.NotConnected,
        ].includes(e.code)
      ) {
        return new ToolGatewayError('MCP connection lost', 'disconnected', { cause: e });
      }
      return new ToolGatewayError(`MCP protocol error (${e.code})`, 'protocol', { cause: e });
    }
    // fetch() network failures surface as TypeError / connection errors
    return new ToolGatewayError('MCP server unreachable', 'disconnected', { cause: e });
  }

  /** Drop the connection so the next call re-initializes (connection recovery). */
  private async reset(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    this.cache = undefined;
    await c?.close().catch(() => undefined);
  }

  async listTools(opts: { refresh?: boolean } = {}): Promise<GatewayTool[]> {
    const ttl = this.o.toolCacheMs ?? 60_000;
    if (!opts.refresh && this.cache && Date.now() - this.cache.at < ttl) return this.cache.tools;
    try {
      const c = await this.connect();
      const { tools } = await c.listTools(); // follows pagination cursors internally
      const out: GatewayTool[] = [];
      for (const t of tools) {
        const parameters = toFunctionParameters(t.inputSchema);
        if (!parameters) {
          this.o.onWarn?.('skipping tool with incompatible input schema', { tool: t.name });
          continue;
        }
        const { $schema: _s, ...outputSchema } = (t.outputSchema ?? {}) as Record<string, unknown>;
        out.push({
          name: t.name,
          description: t.description,
          inputSchema: parameters,
          ...(t.outputSchema ? { outputSchema } : {}),
        });
      }
      this.cache = { at: Date.now(), tools: out };
      return out;
    } catch (e) {
      const err = this.normalize(e);
      if (err.kind === 'disconnected') await this.reset();
      throw err;
    }
  }

  async callTool(req: ToolCallRequest): Promise<ToolCallResult> {
    try {
      const c = await this.connect();
      const meta: Record<string, unknown> = { [CORRELATION_META_KEY]: req.correlationId };
      if (req.idempotencyKey) meta[IDEMPOTENCY_META_KEY] = req.idempotencyKey;
      if (req.grant) meta[APPROVAL_META_KEY] = req.grant;
      const r = await c.callTool(
        { name: req.name, arguments: req.args, _meta: meta },
        { signal: req.signal, timeout: req.timeoutMs },
      );
      const text = (r.content ?? []).flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
      return { isError: r.isError === true, data: r.structuredContent ?? text };
    } catch (e) {
      const err = this.normalize(e, req.signal);
      if (err.kind === 'disconnected') await this.reset();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.reset();
  }
}
