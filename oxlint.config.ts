import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  // scenarios/ is test code; `pnpm scenarios` type-checks it before Playwright runs.
  jsPlugins: [...(cloudflare.jsPlugins ?? []), { name: 'artifacts', specifier: './scripts/oxlint-browser-tokens.mjs' }],
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), '**/dist/**', '**/.cloudflare/**', 'scenarios/**', '**/components/kumo/**'],
  overrides: [
    {
      // Browser code: an Authorization value written here ships to every visitor.
      // Server code (`worker/`, `scenarios/server`, tests) may send a real one.
      // scenarios/ is ignored above, so `pnpm lint` runs this rule on its browser
      // code (`apps`, `shared`) with scripts/oxlint-scenario-browser.json.
      files: ['examples/*/src/**/*.{ts,tsx}', 'templates/*/src/**/*.{ts,tsx}'],
      rules: {
        'artifacts/no-fixed-authorization': 'error',
      },
    },
    {
      // Browser-facing code must never import server-only transports (credential leak guard).
      files: ['packages/sdk/src/react/**/*.{ts,tsx}', 'examples/*/src/**/*.{ts,tsx}', 'templates/*/src/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [
              {
                name: '@cloudflare/artifacts/server',
                message: 'Server-only entry (handler, binding and API-token transports): use createProxyTransport in browser code.',
                // Types erase at build time; the REST wire types live here for custom transports.
                allowTypeImports: true,
              },
              {
                name: '../cloudflare.js',
                message: 'Server-only transport: use createProxyTransport in browser code.',
              },
              {
                name: '../binding.js',
                importNames: ['createBindingTransport'],
                message: 'Server-only transport: use createProxyTransport in browser code.',
              },
            ],
          },
        ],
      },
    },
    {
      // The store is framework-free, so a Vue, Solid or Svelte adapter gets the same rules React does.
      files: ['packages/sdk/src/store/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [
              { name: 'react', message: 'src/store is framework-free: React glue lives in src/react.' },
              { name: 'react-dom', message: 'src/store is framework-free.' },
              { name: '../react/index.js', message: 'src/store is framework-free: React glue lives in src/react.' },
            ],
            patterns: [{ group: ['react/*', 'react-dom/*'], message: 'src/store is framework-free.' }],
          },
        ],
      },
    },
    {
      // Generic wire-deserialization & in-memory store boundaries narrow `unknown` to caller generic `T`.
      files: [
        'packages/sdk/src/transport.ts',
        'packages/sdk/src/cloudflare.ts',
        'packages/sdk/src/binding.ts',
        'packages/sdk/src/mock/index.ts',
        'packages/sdk/src/react/index.ts',
        'packages/sdk/src/store/*.ts',
        'examples/artifacts-explorer/src/demoTokens.ts',
        '**/*.test.ts',
        '**/*.test.tsx',
      ],
      rules: {
        'typescript/no-unsafe-type-assertion': 'off',
      },
    },
  ],
});
