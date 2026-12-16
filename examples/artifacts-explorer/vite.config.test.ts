import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { localFilesStayLocal } from './vite.config';

it('a build leaves out gitignored local names and the avatar', async () => {
  const root = await mkdtemp(join(tmpdir(), 'explorer-local-'));
  try {
    await mkdir(join(root, 'public'));
    await writeFile(join(root, 'public', 'avatar.png'), 'local photo');
    await writeFile(join(root, 'people.local.ts'), "export const people = { maya: 'LOCAL-NAME' };\n");
    // As src/people.ts reads it.
    await writeFile(join(root, 'main.ts'), "export const local = import.meta.glob('./people.local.ts', { eager: true });\n");
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [localFilesStayLocal()],
      build: { outDir: join(root, 'dist'), lib: { entry: join(root, 'main.ts'), formats: ['es'], fileName: 'main' } },
    });
    const files = await readdir(join(root, 'dist'));
    expect(files).not.toContain('avatar.png');
    const code = await Promise.all(files.map((file) => readFile(join(root, 'dist', file), 'utf8')));
    expect(code.join('\n')).not.toContain('LOCAL-NAME');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
