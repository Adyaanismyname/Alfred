import { gh } from './programs/gh.js';
import type { CliProgramSpec } from './types.js';

export * from './types.js';
export * from './validate.js';
export * from './docs.js';
export * from './exec.js';
export { gh };

/** Every program Alfred can run. Registering another CLI = one spec file and a line here; the agent is untouched. */
export const PROGRAMS: Record<string, CliProgramSpec> = { gh };
