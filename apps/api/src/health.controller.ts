import { Controller, Get, HttpException, HttpStatus, Inject } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { READINESS_CHECKS, type ReadinessCheck } from './tokens.js';

@ApiTags('health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(@Inject(READINESS_CHECKS) private readonly checks: ReadinessCheck[]) {}

  @Get('live')
  @ApiOperation({ summary: 'Process is up (no dependency checks)' })
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @ApiOperation({ summary: 'All dependencies reachable; returns 503 otherwise' })
  async ready() {
    const results = await Promise.all(
      this.checks.map(async (c) => {
        try {
          await Promise.race([
            c.check(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000)),
          ]);
          return [c.name, 'ok'] as const;
        } catch {
          return [c.name, 'unavailable'] as const; // never leak connection strings or errors
        }
      }),
    );
    const body = {
      status: results.every(([, s]) => s === 'ok') ? 'ok' : 'degraded',
      checks: Object.fromEntries(results),
    };
    if (body.status !== 'ok') throw new HttpException(body, HttpStatus.SERVICE_UNAVAILABLE);
    return body;
  }
}
