// Packs the SDK (or takes a tarball: `node scripts/check-packed.mjs <file.tgz>`),
// puts it in a temp project and runs packed-smoke.mjs there. Unit tests import
// src/, so only this catches a bug in how dist/ is bundled, such as the React
// entry carrying its own copy of the error classes. It runs twice: on the React
// the SDK develops with, then on React 18, the floor of the peer range. Nothing
// is installed: see packed-project.mjs. Run `pnpm build` first.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packedDeps, packedProject } from './packed-project.mjs';

const pkgRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(pkgRoot, '../..');
const tsc = join(repoRoot, 'node_modules/.bin/tsc');

/** Verifies every exported subpath resolves its types under NodeNext (ESM) resolution. */
function checkNodeNextTypes(dir, sdk) {
  const manifest = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'));
  const lines = Object.keys(manifest.exports).map((subpath, index) => {
    const spec = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    if (subpath.endsWith('.json')) {
      return `import m${index} from '${spec}' with { type: 'json' }; void m${index};`;
    }
    return `import * as m${index} from '${spec}'; void m${index};`;
  });
  lines.push(`
import { createArtifactsLoaders } from '@cloudflare/artifacts';
import { createReadOnlyArtifactsClient, createReadOnlyBindingTransport, type ReadOnlyArtifactsWorkerBinding } from '@cloudflare/artifacts/server';
import { ArtifactsReader, ArtifactsWriter, ArtifactsTokenIssuer, makeArtifactsReaderLayer, makeTransportLayer } from '@cloudflare/artifacts/effect';
import { Effect, Layer } from 'effect';

declare const binding: ReadOnlyArtifactsWorkerBinding;
const reader = createReadOnlyArtifactsClient({ binding });
const refs: Promise<import('@cloudflare/artifacts').ArtifactRefs> = reader.listRefs('app');
reader.repo('app').fileText({ ref: 'HEAD', path: 'README.md' });
const view: import('@cloudflare/artifacts').RepoSnapshot = await reader.repo('app').snapshot('main');
await view.getFile('README.md', { maxBytes: 1024 });
await view.listFilePaths({ maxEntries: 50 });
// @ts-expect-error A snapshot cannot switch revision while paging.
await view.listCommits({ ref: 'main' });
// @ts-expect-error A snapshot never exposes token issuance.
view.tokens.create({});
// @ts-expect-error A read-only client has no write access.
reader.deleteRepo('app');
// @ts-expect-error Scoped handles have no token capability.
reader.repo('app').tokens.list();
// @ts-expect-error A single binding fixes the namespace.
reader.listRefs('other-namespace', 'app');
// @ts-expect-error No underlying unrestricted engine.
reader.effect;

const namespaces = { demo: binding };
createArtifactsLoaders(createReadOnlyArtifactsClient({ namespaces }));
const transport = createReadOnlyBindingTransport({ namespaces });
const layer = makeArtifactsReaderLayer().pipe(Layer.provide(makeTransportLayer(transport)));
const read = Effect.gen(function* () {
  const service = yield* ArtifactsReader;
  const pinned: import('@cloudflare/artifacts/effect').ArtifactsEffectSnapshot = yield* service.snapshot('demo', 'app');
  yield* pinned.listCommits({ limit: 1 });
  // @ts-expect-error Reader is not an issuer.
  service.createToken('demo', { repo: 'app', scope: 'read' });
  return yield* service.listRefs('demo', 'app');
});
Effect.runPromise(read.pipe(Effect.provide(layer)));
const write = Effect.gen(function* () {
  const writer = yield* ArtifactsWriter;
  const receipt = yield* writer.createRepo('demo', { name: 'app' });
  // @ts-expect-error No implicit token in a writer receipt.
  receipt.token;
  const issuer = yield* ArtifactsTokenIssuer;
  // @ts-expect-error Token management does not grant repository mutations.
  issuer.deleteRepo('demo', 'app');
});
// @ts-expect-error Supplying only the reader leaves two requirements unsatisfied.
Effect.runPromise(write.pipe(Effect.provide(layer)));
`);
  writeFileSync(join(dir, 'type-probe.ts'), `${lines.join('\n')}\n`);
  writeFileSync(
    join(dir, 'tsconfig.type-probe.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'ES2022',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      include: ['type-probe.ts'],
    })
  );
  execFileSync(tsc, ['-p', 'tsconfig.type-probe.json'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
}

const packDir = mkdtempSync(join(tmpdir(), 'artifacts-sdk-pack-'));
const dirs = [packDir];
try {
  let tarball = process.argv[2] ? resolve(process.argv[2]) : undefined;
  if (!tarball) {
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: pkgRoot, stdio: 'ignore' });
    tarball = join(packDir, readdirSync(packDir).find((file) => file.endsWith('.tgz')) ?? '');
  }
  // Exercise the actual tarball with only its declared runtime dependency.
  const core = packedProject(tarball, packedDeps('react-19'), ['effect']);
  dirs.push(core);
  execFileSync('node', ['--input-type=module', '-e', `
    import { createArtifactsClient } from '@cloudflare/artifacts';
    import { createArtifactsStore, createArtifactsQueries } from '@cloudflare/artifacts/store';
    import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';
    import { makeArtifactsEffectClient } from '@cloudflare/artifacts/effect';
    import { Effect } from 'effect';
    import assert from 'node:assert/strict';
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    const client = createArtifactsClient({ transport });
    const store = createArtifactsStore({ client });
    const query = createArtifactsQueries(client).repo('acme-agents', 'agent-checkout-app');
    const result = await store.fetch(query);
    const direct = await Effect.runPromise(makeArtifactsEffectClient(transport).getRepo('acme-agents', 'agent-checkout-app'));
    assert.deepEqual(result, direct);
    store.dispose();
  `], { cwd: core, stdio: 'inherit' });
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
    if (deps === 'react-19') {
      checkNodeNextTypes(dir, sdk);
    }
    copyFileSync(join(pkgRoot, 'scripts/packed-smoke.mjs'), join(dir, 'packed-smoke.mjs'));
    execFileSync('node', ['packed-smoke.mjs'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
  }
} finally {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}
