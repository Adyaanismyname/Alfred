import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

// The real-model evaluation. It spends API tokens, so it is never part of `pnpm test`: run `pnpm eval:live`.
export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ['tests/live/**/*.eval.ts'],
      testTimeout: 6 * 3600_000,
      hookTimeout: 600_000,
      reporters: ['default'],
    },
  }),
);
