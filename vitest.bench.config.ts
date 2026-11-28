import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Benchmarks: slow, opt-in, never part of `pnpm test`. Run `pnpm bench` (needs the test database).
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alfred\/([^/]+)$/, replacement: r('./packages/$1/src/index.ts') },
      { find: /^@alfred\/([^/]+)\/(.+)$/, replacement: r('./packages/$1/src/$2.ts') },
    ],
  },
  test: {
    include: ['tests/bench/**/*.bench.ts'],
    fileParallelism: false,
    testTimeout: 15 * 60_000,
  },
});
