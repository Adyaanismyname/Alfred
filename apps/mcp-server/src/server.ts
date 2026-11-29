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
import type { GmailToolDeps } from './tools/gmail.js';
import type { LmsToolDeps } from './tools/lms.js';
import type { CliToolDeps } from './tools/cli.js';
import type { CodingToolDeps } from './tools/coding.js';
import type { GoogleFeature, GoogleOAuthService } from '@alfred/integrations/google';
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
  /** Gmail tools plus the private /internal/google/* routes the API uses to connect an account. */
  google?: { tools: GmailToolDeps; oauth: GoogleOAuthService };
  /** Read-only Moodle LMS tools. */
  lms?: LmsToolDeps;
  /** cli_* tools (GitHub CLI...) through the isolated runner. */
  cli?: CliToolDeps;
  /** coding_* tools (Claude Code in the isolated coding-runner). */
  coding?: CodingToolDeps;
}

const FEATURES = new Set<GoogleFeature>([
  'gmail_read',
  'gmail_compose',
  'gmail_modify',
  'calendar_read',
  'calendar_write',
]);

/**
 * Connecting an account happens here, not in the API: only this process holds the credential key and talks to
 * Google. Same bearer token as /mcp; reachable only on the private network.
 */
async function googleRoute(
  oauth: GoogleOAuthService,
  path: string,
  body: Record<string, unknown>,
): Promise<[number, unknown]> {
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : '');
  try {
    if (path === '/internal/google/start') {
      const features = Array.isArray(body.features)
        ? body.features.filter((f): f is GoogleFeature => FEATURES.has(f as GoogleFeature))
        : [];
      return [200, await oauth.start(features)];
    }
    if (path === '/internal/google/complete') {
      if (!str('state') || !str('code')) return [400, { error: 'state and code are required' }];
      return [200, await oauth.complete(str('state'), str('code'))];
    }
    if (path === '/internal/google/disconnect') {
      if (!str('accountId')) return [400, { error: 'accountId is required' }];
      return [200, await oauth.disconnect(str('accountId'))];
    }
    return [404, { error: 'not found' }];
  } catch (e) {
    // These messages are ours (invalid state, missing refresh token...), never token material.
    return [400, { error: e instanceof Error ? e.message.slice(0, 300) : 'failed' }];
  }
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
      gmail: o.google?.tools,
      lms: o.lms,
      cli: o.cli,
      coding: o.coding,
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
    const path = req.url?.split('?')[0] ?? '';
    if (o.google && req.method === 'POST' && path.startsWith('/internal/google/')) {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 16_384) req.destroy();
        else chunks.push(c);
      });
      req.on('end', () => {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          return reject(400, 'invalid json');
        }
        void googleRoute(o.google!.oauth, path, body).then(([status, out]) =>
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out)),
        );
      });
      return;
    }
    if (path !== '/mcp') return reject(404, 'not found');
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
