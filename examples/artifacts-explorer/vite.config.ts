import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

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
    // One app chunk holds React, Kumo and the Artifacts block (~1.2 MB, ~390 kB
    // gzip). Kumo's Shiki grammars load lazily, per open file.
    chunkSizeWarningLimit: 1300,
  },
});
