// Builds and packs the SDK twice from a clean dist/ and fails unless both
// tarballs have the same sha256, so the digest of a local pack matches the one
// the release job publishes. On a mismatch it names the files that differ.
// A build that varies only now and then may still pass one run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pkgRoot = resolve(import.meta.dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'artifacts-sdk-repro-'));
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

try {
  const packs = [1, 2].map((run) => {
    const dir = join(workDir, String(run));
    rmSync(join(pkgRoot, 'dist'), { recursive: true, force: true });
    // Not `pnpm build`: that task can answer from its cache instead of building.
    execFileSync('pnpm', ['exec', 'vp', 'pack'], { cwd: pkgRoot, stdio: 'ignore' });
    execFileSync('pnpm', ['pack', '--pack-destination', dir], { cwd: pkgRoot, stdio: 'ignore' });
    const tarball = join(dir, readdirSync(dir).find((file) => file.endsWith('.tgz')) ?? '');
    return { dir, tarball, digest: sha256(tarball) };
  });
  const [first, second] = packs;
  if (first.digest !== second.digest) {
    const [a, b] = packs.map(({ dir, tarball }) => {
      const out = join(dir, 'x');
      mkdirSync(out);
      execFileSync('tar', ['-xzf', tarball, '-C', out]);
      const files = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((file) => statSync(join(out, file)).isFile());
      return new Map(files.map((file) => [file, sha256(join(out, file))]));
    });
    const differ = [...new Set([...a.keys(), ...b.keys()])].filter((file) => a.get(file) !== b.get(file)).sort();
    throw new Error(`Two clean packs differ (${first.digest} vs ${second.digest}): ${differ.join(', ')}`);
  }
  process.stdout.write(`two clean packs match: sha256 ${first.digest}\n`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
