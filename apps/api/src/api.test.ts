import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { createLogger } from '@alfred/observability';
import type { ToolGateway } from '@alfred/agent-core';
import { AppModule } from './app.module.js';

const TOKEN = 'o'.repeat(40);
let app: INestApplication;
let base = '';
let redisUp = true;
let gatewayUp = true;

const gateway: ToolGateway = {
  async listTools() {
    if (!gatewayUp) throw new Error('down');
    return [
      { name: 'system_get_time', inputSchema: { type: 'object' } },
      { name: 'unlisted_tool', inputSchema: { type: 'object' } }, // no manifest policy -> must stay invisible
    ];
  },
  async callTool() {
    throw new Error('not used');
  },
};

beforeAll(async () => {
  app = await NestFactory.create(
    AppModule.register({
      config: { ownerToken: TOKEN, openApiEnabled: false },
      log: createLogger({ service: 'test', level: 'silent' }),
      gateway,
      services: {} as never, // these tests do not exercise the stateful controllers
      checks: [
        { name: 'postgres', check: async () => {} },
        {
          name: 'redis',
          check: async () => {
            if (!redisUp) throw new Error('redis://secret-host:6379 refused');
          },
        },
      ],
    }),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(() => app.close());

const get = (p: string, token?: string) =>
  fetch(base + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('health', () => {
  it('live is always ok', async () => {
    expect(await (await get('/health/live')).json()).toEqual({ status: 'ok' });
  });
  it('ready is 200 when every dependency is up', async () => {
    const r = await get('/health/ready');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
  });
  it('ready is 503 when a dependency is down and leaks no connection details', async () => {
    redisUp = false;
    const r = await get('/health/ready');
    const text = await r.text();
    redisUp = true;
    expect(r.status).toBe(503);
    expect(text).toContain('unavailable');
    expect(text).not.toContain('secret-host');
  });
});

describe('owner-only /v1', () => {
  it('rejects missing and wrong tokens', async () => {
    expect((await get('/v1/tools')).status).toBe(401);
    expect((await get('/v1/tools', 'x'.repeat(40))).status).toBe(401);
    expect((await get('/v1/tools', 'short')).status).toBe(401);
  });
  it('lists only tools that have a manifest policy', async () => {
    const r = await get('/v1/tools', TOKEN);
    expect(r.status).toBe(200);
    const { tools } = (await r.json()) as { tools: Array<{ name: string; risk: string }> };
    expect(tools.map((t) => t.name)).toEqual(['system_get_time']);
    expect(tools[0]!.risk).toBe('read');
  });
  it('reports 503 (not a crash) when the MCP server is unreachable', async () => {
    gatewayUp = false;
    const r = await get('/v1/tools', TOKEN);
    gatewayUp = true;
    expect(r.status).toBe(503);
  });
});

describe('unknown routes', () => {
  it('has no public registration or admin surface', async () => {
    for (const p of ['/register', '/admin', '/v1/users'])
      expect((await get(p, TOKEN)).status).toBe(404);
  });
});
