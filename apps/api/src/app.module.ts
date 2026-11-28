import { Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { ToolGateway } from '@alfred/agent-core';
import type { Logger } from '@alfred/observability';
import { HealthController } from './health.controller.js';
import { ToolsController } from './tools.controller.js';
import {
  ApprovalsController,
  DiagnosticsController,
  LatencyDiagnosticsController,
  ConversationsController,
  GoogleCallbackController,
  IntegrationsController,
  MemoriesController,
  RunsController,
  TasksController,
  WhatsAppAdminController,
} from './controllers.js';
import type { Services } from './services.js';
import { OwnerGuard } from './auth.guard.js';
import {
  APP_CONFIG,
  LOGGER,
  READINESS_CHECKS,
  SERVICES,
  TOOL_GATEWAY,
  type AppConfig,
  type ReadinessCheck,
} from './tokens.js';

export interface AppModuleOptions {
  config: AppConfig;
  log: Logger;
  checks: ReadinessCheck[];
  gateway: ToolGateway;
  services: Services;
}

@Module({})
export class AppModule {
  /** Infrastructure is built in main.ts and injected, so tests can swap any piece. */
  static register(o: AppModuleOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
      controllers: [
        HealthController,
        ToolsController,
        RunsController,
        TasksController,
        ApprovalsController,
        MemoriesController,
        ConversationsController,
        WhatsAppAdminController,
        DiagnosticsController,
        LatencyDiagnosticsController,
        IntegrationsController,
        GoogleCallbackController,
      ],
      providers: [
        OwnerGuard,
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_CONFIG, useValue: o.config },
        { provide: LOGGER, useValue: o.log },
        { provide: READINESS_CHECKS, useValue: o.checks },
        { provide: TOOL_GATEWAY, useValue: o.gateway },
        { provide: SERVICES, useValue: o.services },
      ],
    };
  }
}
