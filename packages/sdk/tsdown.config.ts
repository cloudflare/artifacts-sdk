import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'tsdown';

// One build, so every entry imports the same shared chunks: a second build
// would give `react/index` its own copy of the core (error classes included).
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'effect/index': 'src/effect/index.ts',
    'server/index': 'src/server/index.ts',
    'mock/index': 'src/mock/index.ts',
    'store/index': 'src/store/index.ts',
    'react/index': 'src/react/index.ts',
  },
  format: ['esm'],
  fixedExtension: false,
  // No .d.ts maps: they point at src/, which the package does not ship, and
  // rolldown-plugin-dts 0.17 writes their mappings differently from build to build.
  dts: { sourcemap: false },
  clean: true,
  sourcemap: true,
  deps: { neverBundle: ['react', 'effect'] },
  plugins: [
    {
      // rolldown-plugin-dts 0.17 drops the .d.ts maps but leaves their
      // sourceMappingURL comments; later releases remove them the same way.
      name: 'drop-dts-map-urls',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk' && chunk.fileName.endsWith('.d.ts')) {
            chunk.code = chunk.code.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n');
          }
        }
      },
    },
  ],
  // Only the React entry is a client module; the shared chunks stay usable on a server.
  banner: ({ fileName }) => (fileName.startsWith('react/index.') ? { js: "'use client';" } : undefined),
  hooks: {
    // Maps point at src/ by file and line; the TypeScript itself stays out of the
    // package (rolldown has no option for that yet). check-packed.mjs asserts it.
    'build:done': () => {
      for (const file of readdirSync('dist', { recursive: true, encoding: 'utf8' })) {
        if (file.endsWith('.map')) {
          const path = join('dist', file);
          const map: unknown = JSON.parse(readFileSync(path, 'utf8'));
          if (typeof map === 'object' && map !== null && 'sourcesContent' in map) {
            const { sourcesContent: _dropped, ...rest } = map;
            writeFileSync(path, JSON.stringify(rest));
          }
        }
      }
    },
  },
});
