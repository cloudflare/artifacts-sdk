// A temp project for checking a packed tarball without installing anything: the
// tarball is unpacked into node_modules, and every other package is a link into
// one of packed-deps/*, which the workspace lockfile pins. No registry request
// and no install script runs, so the check is safe in the release job too.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Each packed-deps/* package, by the folder name the checks pass. */
export const packedDeps = (name) => resolve(import.meta.dirname, 'packed-deps', name);

/**
 * Makes the project and returns its folder. `deps` is a packed-deps/* folder:
 * its `dependencies` are linked by name.
 */
export function packedProject(tarball, deps, only) {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-sdk-packed-'));
  const modules = join(dir, 'node_modules');
  const sdk = join(modules, '@cloudflare', 'artifacts');
  mkdirSync(sdk, { recursive: true });
  // npm tarballs hold one `package/` folder.
  execFileSync('tar', ['-xzf', tarball, '-C', sdk, '--strip-components=1']);
  const manifest = JSON.parse(readFileSync(join(deps, 'package.json'), 'utf8'));
  for (const name of Object.keys(manifest.dependencies)) {
    if (only && !only.includes(name)) {continue;}
    const link = join(modules, name);
    mkdirSync(dirname(link), { recursive: true });
    // The real folder, so a package's own dependencies resolve next to it, and
    // react-dom finds the same React instance the SDK does.
    symlinkSync(realpathSync(join(deps, 'node_modules', name)), link, 'dir');
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'artifacts-sdk-packed-check', private: true, type: 'module' }));
  return dir;
}
