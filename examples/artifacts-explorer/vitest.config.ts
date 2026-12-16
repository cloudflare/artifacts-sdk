import { defineConfig } from 'vitest/config';

// Not vite.config.ts: the tests need none of the app's plugins.
export default defineConfig({ test: { include: ['src/**/*.test.ts', 'worker/**/*.test.ts', 'vite.config.test.ts'] } });
