// Every integration's tool definitions, as the agent would see them. Handlers are never called, so they get stubs.
import type { AddressInfo } from 'node:net';
import { PROGRAMS } from '@alfred/cli';
import type { LlmToolDef } from '@alfred/llm-provider';
import { McpToolClient } from '@alfred/mcp-client';
import { createLogger } from '@alfred/observability';
import { defaultRegistry } from '@alfred/permissions';
import { createMcpHttpServer } from '../../apps/mcp-server/src/server.js';

export async function fullRegistry(): Promise<LlmToolDef[]> {
  const token = 't'.repeat(40);
  const stub = {} as never;
  const srv = createMcpHttpServer({
    authToken: token,
    approvalSecret: 'a'.repeat(40),
    allowedHosts: ['127.0.0.1'],
    defaultTimezone: 'Asia/Karachi',
    log: createLogger({ service: 't', level: 'silent' }),
    demoTools: false,
    memory: stub,
    assistant: stub,
    google: { tools: stub, oauth: stub },
    lms: stub,
    cli: { programs: PROGRAMS, allowWrites: false } as never,
    coding: stub,
  });
  await new Promise<void>((r) => srv.http.listen(0, '127.0.0.1', () => r()));
  const client = new McpToolClient({
    url: `http://127.0.0.1:${(srv.http.address() as AddressInfo).port}/mcp`,
    token,
    toolCacheMs: 0,
  });
  try {
    return (await client.listTools()).flatMap((t) => {
      const p = defaultRegistry.get(t.name);
      return p && p.risk !== 'restricted'
        ? [{ name: t.name, description: p.description, parameters: t.inputSchema }]
        : [];
    });
  } finally {
    await client.close();
    await srv.close();
  }
}
