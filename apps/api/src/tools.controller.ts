import { Controller, Get, Inject, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { ToolGateway } from '@alfred/agent-core';
import { defaultRegistry } from '@alfred/permissions';
import { OwnerGuard } from './auth.guard.js';
import { TOOL_GATEWAY } from './tokens.js';

@ApiTags('tools')
@ApiBearerAuth()
@UseGuards(OwnerGuard)
@Controller('v1/tools')
export class ToolsController {
  constructor(@Inject(TOOL_GATEWAY) private readonly gateway: ToolGateway) {}

  @Get()
  @ApiOperation({
    summary: 'Tools discovered from the MCP server that also have a policy in the manifest',
  })
  async list() {
    let discovered;
    try {
      discovered = await this.gateway.listTools();
    } catch {
      throw new ServiceUnavailableException('MCP server unavailable');
    }
    return {
      tools: discovered.flatMap((t) => {
        const p = defaultRegistry.get(t.name);
        return p
          ? [
              {
                name: p.name,
                namespace: p.namespace,
                risk: p.risk,
                readOnly: p.readOnly,
                requiresApproval: p.requiresApproval,
                timeoutMs: p.timeoutMs,
              },
            ]
          : []; // tools without a manifest policy are invisible
      }),
    };
  }
}
