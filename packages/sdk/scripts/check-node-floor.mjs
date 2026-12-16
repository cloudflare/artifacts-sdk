// Puts a packed tarball in a temp project and, on the Node running this script,
// imports every entry point and does one mock read. CI runs it on the lowest Node
// that `engines.node` allows (the "Node 20" job), so the floor is tested, not assumed.
// Uses only what Node 20 has; pnpm and the dev tools need a newer Node, so pack
// first. Nothing is installed: see packed-project.mjs.
//
// Usage: node scripts/check-node-floor.mjs <path/to/cloudflare-artifacts-x.y.z.tgz>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packedDeps, packedProject } from './packed-project.mjs';

const pkgRoot = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
const floor = Number(/^>=(\d+)$/.exec(pkg.engines.node)?.[1]);
const major = Number(process.versions.node.split('.')[0]);
assert.equal(major, floor, `run this on Node ${floor} (engines.node is "${pkg.engines.node}"), not ${process.version}`);

const tarball = resolve(process.argv[2] ?? '');
assert.ok(tarball.endsWith('.tgz'), 'pass the packed tarball');

const dir = packedProject(tarball, packedDeps('react-19'));
try {
  writeFileSync(
    join(dir, 'smoke.mjs'),
    `const entries = ['', '/effect', '/server', '/store', '/react', '/mock'];
for (const entry of entries) {
  const mod = await import('@cloudflare/artifacts' + entry);
  if (Object.keys(mod).length === 0) throw new Error('no exports from @cloudflare/artifacts' + entry);
}
const { createArtifactsClient } = await import('@cloudflare/artifacts');
const { createMockArtifactsTransport } = await import('@cloudflare/artifacts/mock');
const repo = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) }).repo('acme-agents', 'agent-checkout-app');
const text = await repo.fileText({ ref: 'HEAD', path: 'README.md' });
if (!text) throw new Error('mock read returned nothing');
process.stdout.write(\`packed package on Node \${process.version}: \${entries.length} entry points import, mock read ok\\n\`);
`
  );
  execFileSync(process.execPath, ['smoke.mjs'], { cwd: dir, stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
