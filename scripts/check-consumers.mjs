// Optional compatibility matrix. Keep the external toolchains in a disposable
// consumer project so dependencies cannot resolve from the workspace.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'artifacts-consumers-'));
try {
  cpSync(join(root, 'scenarios/compat'), dir, { recursive: true });
  execFileSync('pnpm', ['pack', '--pack-destination', dir], { cwd: join(root, 'packages/sdk'), stdio: 'ignore' });
  const archive = readdirSync(dir).find((file) => file.endsWith('.tgz'));
  if (!archive) {throw new Error('Missing packed SDK');}
  renameSync(join(dir, archive), join(dir, 'sdk.tgz'));
  execFileSync('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' });
  execFileSync('npm', ['test'], { cwd: dir, stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
