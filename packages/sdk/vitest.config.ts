import { defineConfig } from 'vitest/config';

/**
 * Default CI test config — runs only fast, do-or-die critical tests.
 * On-demand dev/perf/React validation lives in `*.dev.test.ts(x)`
 * and runs via `pnpm test:dev`.
 */
export default defineConfig({
  test: {
    // `*.test.tsx` runs in jsdom (each file says so in a `@vitest-environment` comment).
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['src/**/*.dev.test.ts', 'src/**/*.dev.test.tsx'],
  },
});
