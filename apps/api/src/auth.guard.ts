import { timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './tokens.js';

/** Single-user deployment: every /v1 route requires the owner bearer token. No registration, no roles. */
@Injectable()
export class OwnerGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    const header: string | undefined = ctx.switchToHttp().getRequest().headers?.authorization;
    const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '');
    const want = Buffer.from(this.cfg.ownerToken);
    if (given.length !== want.length || !timingSafeEqual(given, want))
      throw new UnauthorizedException();
    return true;
  }
}
