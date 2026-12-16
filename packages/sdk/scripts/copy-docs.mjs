// Copies the repo's docs/ and llms.txt into the package before it is packed,
// so agents and people reading node_modules get them. Links stay relative:
// llms.txt and README.md point at docs/, which sits beside them.
import { cpSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const pkgRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(pkgRoot, '../..');

rmSync(resolve(pkgRoot, 'docs'), { recursive: true, force: true });
cpSync(resolve(repoRoot, 'docs'), resolve(pkgRoot, 'docs'), { recursive: true });
cpSync(resolve(repoRoot, 'llms.txt'), resolve(pkgRoot, 'llms.txt'));
