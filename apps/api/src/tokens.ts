// Injection tokens keep controllers independent of concrete infrastructure.
export const APP_CONFIG = Symbol('APP_CONFIG');
export const LOGGER = Symbol('LOGGER');
export const READINESS_CHECKS = Symbol('READINESS_CHECKS');
export const TOOL_GATEWAY = Symbol('TOOL_GATEWAY');
export const SERVICES = Symbol('SERVICES');

export interface ReadinessCheck {
  name: string;
  check(): Promise<void>; // throws when the dependency is unavailable
}

export interface AppConfig {
  ownerToken: string;
  openApiEnabled: boolean;
}
