import assert from 'node:assert/strict';
import test from 'node:test';
import { decideRelease, isShippedPath, parseChangesetBump } from './release-label.mjs';

await test('isShippedPath classifies shipped vs non-shipped paths', () => {
  for (const path of [
    'packages/sdk/src/client.ts',
    'packages/sdk/package.json',
    'packages/sdk/tsdown.config.ts',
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
    decideRelease({ headRef: 'chore/tsdown', files: ['packages/sdk/tsdown.config.ts'], changesetBumps: [], currentLabels: ['release: next'] }).ok,
    true,
  );
  const manualNone = decideRelease({
    headRef: 'chore/tsdown',
    files: ['packages/sdk/tsdown.config.ts'],
    changesetBumps: [],
    currentLabels: ['release: none'],
  });
  assert.equal(manualNone.ok, false);
  assert.equal(manualNone.label, null);
});
