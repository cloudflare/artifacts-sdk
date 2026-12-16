// Packs the SDK (or takes a tarball: `node scripts/check-packed.mjs <file.tgz>`),
// puts it in a temp project and runs packed-smoke.mjs there. Unit tests import
// src/, so only this catches a bug in how dist/ is bundled, such as the React
// entry carrying its own copy of the error classes. It runs twice: on the React
// the SDK develops with, then on React 18, the floor of the peer range. Nothing
// is installed: see packed-project.mjs. Run `pnpm build` first.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packedDeps, packedProject } from './packed-project.mjs';

const pkgRoot = resolve(import.meta.dirname, '..');
const packDir = mkdtempSync(join(tmpdir(), 'artifacts-sdk-pack-'));
const dirs = [packDir];
try {
  let tarball = process.argv[2] ? resolve(process.argv[2]) : undefined;
  if (!tarball) {
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: pkgRoot, stdio: 'ignore' });
    tarball = join(packDir, readdirSync(packDir).find((file) => file.endsWith('.tgz')) ?? '');
  }
  for (const deps of ['react-19', 'react-18']) {
    const dir = packedProject(tarball, packedDeps(deps));
    dirs.push(dir);
    // Source maps name src/ files and lines; the source text is not shipped.
    const sdk = join(dir, 'node_modules/@cloudflare/artifacts');
    const maps = readdirSync(sdk, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.map'));
    const withSource = maps.filter((file) => JSON.parse(readFileSync(join(sdk, file), 'utf8')).sourcesContent?.some(Boolean));
    if (maps.length === 0 || withSource.length > 0) {
      throw new Error(`The tarball's source maps must not embed source: ${withSource.join(', ') || 'no maps found'}`);
    }
    copyFileSync(join(pkgRoot, 'scripts/packed-smoke.mjs'), join(dir, 'packed-smoke.mjs'));
    execFileSync('node', ['packed-smoke.mjs'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
  }
} finally {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}
