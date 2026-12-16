// Fails when a tracked file names the npm package by its old name. CODEOWNERS keeps
// it: there it is the GitHub team, not the package.
//
// Usage: node scripts/check-package-name.mjs
import { execFileSync } from 'node:child_process';

const oldName = ['@cloudflare', 'artifacts-sdk'].join('/');
let hits = '';
try {
  hits = execFileSync('git', ['grep', '-n', '-F', oldName, '--', '.', ':!.github/CODEOWNERS'], { encoding: 'utf8' });
} catch (error) {
  // git grep exits 1 when nothing matches.
  if (error.status !== 1) {
    throw error;
  }
}
if (hits) {
  throw new Error(`${oldName} is now @cloudflare/artifacts:\n${hits}`);
}
