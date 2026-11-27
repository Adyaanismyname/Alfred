import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Tests run against TypeScript sources, so no build is needed before `pnpm test`.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alfred\/([^/]+)$/, replacement: r('./packages/$1/src/index.ts') },
      { find: /^@alfred\/([^/]+)\/(.+)$/, replacement: r('./packages/$1/src/$2.ts') },
    ],
  },
  test: {
    // DB-backed suites share one test database; run files one at a time.
    fileParallelism: false,
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});
