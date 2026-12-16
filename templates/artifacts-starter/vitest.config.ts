import { defineConfig } from 'vitest/config';

// Not vite.config.ts: the Worker test needs none of the app's plugins.
export default defineConfig({ test: { include: ['worker/**/*.test.ts'] } });
