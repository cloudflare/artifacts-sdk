import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'artifacts-starter',
    entrypoint: './worker/index.ts',
    compatibilityDate: '2026-12-01',
    observability: { enabled: true },
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*'],
    },
    env: {
      // The same name as src/namespace.ts. `remote: false`: `npm run dev:binding` reads a local simulator, never your account.
      ARTIFACTS: bindings.artifacts({ namespace: 'artifacts-starter', dev: { remote: false } }),
      // From Workers & Pages > your Worker > Access, after you turn on Access. Until they match it, every API request answers 401.
      ACCESS_TEAM_DOMAIN: bindings.text('https://your-team.cloudflareaccess.com'),
      ACCESS_AUD: bindings.text('your-access-application-aud'),
    },
  },
});
