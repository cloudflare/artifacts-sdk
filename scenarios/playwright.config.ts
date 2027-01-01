import { defineConfig } from '@playwright/test';

/** Runs with `pnpm scenarios` and in CI; not part of `pnpm check`. */
export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:5190', viewport: { width: 1400, height: 900 } },
  webServer: [
    {
      command: 'vp dev --port 5190 --strictPort',
      url: 'http://localhost:5190/apps/agent-workspace/',
      reuseExistingServer: false,
    },
    {
      command: 'pnpm --filter artifacts-starter exec vite --mode mock --port 5191 --strictPort',
      url: 'http://localhost:5191/',
      reuseExistingServer: false,
    },
  ],
});
