import { defineConfig } from 'vitest/config';

/**
 * On-demand dev validation, React hook integration, and perf suite.
 * Intentionally excluded from CI (`pnpm test`); run locally with `pnpm test:dev`.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: { name: 'dev-node', include: ['src/**/*.dev.test.ts'], environment: 'node' },
      },
      {
        test: { name: 'dev-react', include: ['src/**/*.dev.test.tsx'], environment: 'jsdom' },
      },
    ],
  },
});
