import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const pkgRoot = resolve(import.meta.dirname, '..');

const distReact = readFileSync(resolve(pkgRoot, 'dist/react/index.js'), 'utf8');
if (!distReact.startsWith('"use client";') && !distReact.startsWith("'use client';")) {
  throw new Error('dist/react/index.js must begin with a "use client" directive');
}

// Follow every reachable chunk so a shared bundle cannot make optional
// application frameworks or server credentials part of a core import.
const seen = new Set();
const pending = ['dist/store/index.js', 'dist/index.js', 'dist/effect/index.js'];
while (pending.length > 0) {
  const file = pending.pop();
  if (seen.has(file)) {
    continue;
  }
  seen.add(file);
  const code = readFileSync(resolve(pkgRoot, file), 'utf8');
  for (const [, spec] of code.matchAll(/(?:^|[;\s])(?:import|export)\s*(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gm)) {
    if (/^(?:react(?:-dom)?|alchemy|@alchemy\.run|@cloudflare\/kumo|cloudflare:workers)($|\/)/.test(spec) ||
      /(?:^|\/)(?:server\/index\.js|binding-[^/]+\.js)$/.test(spec)) {
      throw new Error(`${file} imports ${spec} from a framework-free entry`);
    }
    if (spec.startsWith('.')) {
      pending.push(join(dirname(file), spec));
    }
  }
}
if (seen.size <= 3) {
  throw new Error('dist/store/index.js imports no chunks: the dependency check above read nothing');
}

const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8'));
for (const [subpath, target] of Object.entries(pkg.exports)) {
  if (typeof target === 'string') {
    if (!existsSync(resolve(pkgRoot, target))) {
      throw new Error(`Missing export target for ${subpath}: ${target}`);
    }
    continue;
  }
  for (const kind of ['import', 'types']) {
    if (!existsSync(resolve(pkgRoot, target[kind]))) {
      throw new Error(`Missing ${kind} artifact for ${subpath}: ${target[kind]}`);
    }
  }
}

// The package ships its docs, so `llms.txt` and README links resolve in node_modules.
for (const file of ['llms.txt', 'docs/quickstart.md', 'docs/artifacts-api.md', 'docs/guides/read-only.md', 'docs/guides/snapshots.md']) {
  if (!existsSync(resolve(pkgRoot, file))) {
    throw new Error(`Missing ${file}: run scripts/copy-docs.mjs before packing`);
  }
}
