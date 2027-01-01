import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideRelease,
  isShippedPath,
  parseCatalog,
  parseChangesetBump,
  resolveCatalogDeps,
} from './release-label.mjs';

await test('isShippedPath classifies shipped vs non-shipped paths', () => {
  for (const path of [
    'packages/sdk/src/client.ts',
    'packages/sdk/package.json',
    'packages/sdk/vite.config.ts',
    'packages/sdk/scripts/copy-docs.mjs',
    'docs/quickstart.md',
    'llms.txt',
    'tsconfig.base.json',
  ]) {
    assert.equal(isShippedPath(path), true, path);
  }
  for (const path of [
    'packages/sdk/src/client.test.ts',
    'packages/sdk/src/react/hooks.test.tsx',
    'packages/sdk/scripts/check-packed.mjs',
    'examples/artifacts-explorer/src/App.tsx',
    'templates/artifacts-starter/package.json',
    '.github/workflows/ci.yml',
    'README.md',
  ]) {
    assert.equal(isShippedPath(path), false, path);
  }
});

await test('parseChangesetBump reads frontmatter for @cloudflare/artifacts only', () => {
  assert.equal(parseChangesetBump('---\n"@cloudflare/artifacts": minor\n---\n\nAdd feature.\n'), 'minor');
  assert.equal(parseChangesetBump('---\n"@other/pkg": major\n---\n\nIgnore.\n'), null);
});

await test('decideRelease picks highest bump, waivers, and fails without changeset', () => {
  assert.deepEqual(
    decideRelease({ headRef: 'feat/x', files: ['packages/sdk/src/a.ts'], changesetBumps: ['patch', 'major'], currentLabels: [] }).label,
    'release: major',
  );
  assert.deepEqual(
    decideRelease({ headRef: 'changeset-release/main', files: ['packages/sdk/package.json'], changesetBumps: [], currentLabels: [] }),
    { label: 'release: none', ok: true, reason: 'release PR' },
  );
  assert.equal(
    decideRelease({ headRef: 'chore/vite-config', files: ['packages/sdk/vite.config.ts'], changesetBumps: [], currentLabels: ['release: next'] }).ok,
    true,
  );
  const manualNone = decideRelease({
    headRef: 'chore/vite-config',
    files: ['packages/sdk/vite.config.ts'],
    changesetBumps: [],
    currentLabels: ['release: none'],
  });
  assert.equal(manualNone.ok, false);
  assert.equal(manualNone.label, null);
});

await test('packages/sdk/package.json dev-only changes, dependency bumps, and catalog swaps', () => {
  const basePkg = {
    name: '@cloudflare/artifacts',
    dependencies: { effect: '^4.2.1' },
    devDependencies: { jsdom: '^31.0.1' },
    scripts: { test: 'vitest run' },
  };
  const devOnly = decideRelease({
    headRef: 'dependabot/npm',
    files: ['packages/sdk/package.json'],
    changesetBumps: [],
    currentLabels: [],
    pkgDiff: { basePkg, headPkg: { ...basePkg, devDependencies: { jsdom: '^31.3.0' } } },
  });
  assert.deepEqual(devOnly, { label: 'release: none', ok: true, reason: 'package.json dev-only change' });

  const depBump = { basePkg, headPkg: { ...basePkg, dependencies: { effect: '^4.3.0' } } };
  assert.equal(
    decideRelease({ headRef: 'deps/effect', files: ['packages/sdk/package.json'], changesetBumps: [], currentLabels: [], pkgDiff: depBump }).ok,
    false,
  );
  assert.equal(
    decideRelease({ headRef: 'deps/effect', files: ['packages/sdk/package.json'], changesetBumps: [], currentLabels: ['release: next'], pkgDiff: depBump }).ok,
    true,
  );

  const catalog = parseCatalog("catalog:\n  effect: ^4.2.1\n  '@types/react': ^19.2.0\nminimumReleaseAgeExclude:\n  - foo\n");
  const catalogHead = resolveCatalogDeps({ ...basePkg, dependencies: { effect: 'catalog:' } }, catalog);
  const catalogSwap = decideRelease({
    headRef: 'chore/catalog',
    files: ['packages/sdk/package.json'],
    changesetBumps: [],
    currentLabels: [],
    pkgDiff: { basePkg, headPkg: catalogHead },
  });
  assert.deepEqual(catalogSwap, { label: 'release: none', ok: true, reason: 'package.json dev-only change' });
});
