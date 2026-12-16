import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const vendorChunks = {
  react: /node_modules\/(react|react-dom|scheduler)\//,
  kumo: /node_modules\/(@cloudflare\/kumo|@base-ui|@phosphor-icons)\//,
  pierre: /node_modules\/@pierre\/diffs\//,
  'pierre-trees': /node_modules\/@pierre\/trees\//,
  'pierre-highlights': /node_modules\/@pierre\/highlights\//,
  'pierre-theme': /node_modules\/@pierre\/theme\//,
  'shiki-engine': /node_modules\/@shikijs\/(engine-oniguruma|vscode-textmate)\//,
} satisfies Record<string, RegExp>;

/**
 * `src/*.local.ts` and `public/avatar.png` are gitignored files for trying
 * real names and photos in `vite dev`. A build from such a checkout would
 * ship them to every visitor, so it gets an empty module and no avatar.
 */
export function localFilesStayLocal(): Plugin {
  let outDir = 'dist';
  return {
    name: 'local-files-stay-local',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    load(id) {
      return id.endsWith('.local.ts') ? 'export {};' : null;
    },
    async closeBundle() {
      await rm(resolve(outDir, 'avatar.png'), { force: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), localFilesStayLocal()],
  build: {
    // Three third-party modules exceed 500 kB alone and cannot be split:
    // @pierre/highlights (~860 kB, statically imported by @pierre/diffs) and the
    // lazy Shiki cpp and emacs-lisp grammars (~790 kB, loaded only for those files).
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          for (const [name, pattern] of Object.entries(vendorChunks)) {
            if (pattern.test(id)) {
              return name;
            }
          }
          return undefined;
        },
      },
    },
  },
});
