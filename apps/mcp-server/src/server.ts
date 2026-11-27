import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer, validateHostHeader } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  InMemoryNonceStore,
  defaultRegistry,
  type NonceStore,
  type ToolPolicyRegistry,
} from '@alfred/permissions';
import type { Logger } from '@alfred/observability';
import { registerTools, type DemoOutbox } from './tools/index.js';
import type { AssistantToolDeps } from './tools/assistant.js';
import type { MemoryToolDeps } from './tools/memory.js';

export interface McpHttpServerOptions {
  authToken: string;
  approvalSecret: string;
  allowedHosts: string[];
  defaultTimezone: string;
  log: Logger;
  registry?: ToolPolicyRegistry;
  nonces?: NonceStore;
  /** Enables memory_* tools. Omit when no database is attached. */
  memory?: MemoryToolDeps;
  /** Enables responsibility, briefing and file tools. Needs the database. */
  assistant?: AssistantToolDeps;
  /** Register the demo stubs (default true; the real server sets it from ENABLE_DEMO_TOOLS). */
  demoTools?: boolean;
}

function bearerOk(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function createMcpHttpServer(o: McpHttpServerOptions): {
  http: Server;
  outbox: DemoOutbox;
  close: () => Promise<void>;
} {
  const deps = {
    registry: o.registry ?? defaultRegistry,
    approvalSecret: o.approvalSecret,
    nonces: o.nonces ?? new InMemoryNonceStore(),
    log: o.log,
  };
  const outbox: DemoOutbox = { items: [] };

  // Stateless: a fresh McpServer per request; no session state to lose on restart.
  const handler = createMcpHandler(() => {
    const s = new McpServer({ name: 'alfred-mcp', version: '0.1.0' });
    registerTools(s, deps, {
      defaultTimezone: o.defaultTimezone,
      outbox,
      memory: o.memory,
      assistant: o.assistant,
      demoTools: o.demoTools,
    });
    return s;
  });
  const node = toNodeHandler(handler);

  const http = createServer((req, res) => {
    const reject = (status: number, msg: string) => {
      res
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: msg }));
    };
    if (req.url === '/healthz') return void res.writeHead(200).end('ok');
    if (!bearerOk(req.headers.authorization, o.authToken)) {
      o.log.warn({ path: req.url }, 'rejected unauthenticated MCP request');
      return reject(401, 'unauthorized');
    }
    const host = validateHostHeader(req.headers.host, o.allowedHosts);
    if (!host.ok) return reject(403, 'host not allowed');
    if (req.url?.split('?')[0] !== '/mcp') return reject(404, 'not found');
    void node(req, res);
  });

  return {
    http,
    outbox,
    close: async () => {
      await handler.close();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
