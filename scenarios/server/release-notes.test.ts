import { expect, test } from 'vite-plus/test';
import { readerAt } from './snapshot';
import { gen, provide as provideEffect, runPromise } from 'effect/Effect';
import { provide as provideLayer } from 'effect/Layer';
import { createProxyTransport } from '@cloudflare/artifacts';
import { createReadOnlyArtifactsClient } from '@cloudflare/artifacts/server';
import type { ArtifactCommit, PaginatedResult } from '@cloudflare/artifacts';
import { ArtifactsReader, makeArtifactsReaderLayer, makeProxyTransportLayer } from '@cloudflare/artifacts/effect';
import { SCENARIO_USER_HEADER, createScenarioHandler } from './scenarioServer';

/** A server-side job (CI bot, cron Worker) that writes release notes from a repo's history. */
function inProcessFetch(user: string): typeof fetch {
  const backend = createScenarioHandler();
  return async (input, init) => {
    const request = new Request(new URL(String(input), 'http://backend.local'), init);
    request.headers.set(SCENARIO_USER_HEADER, user);
    return backend.fetch(request);
  };
}

test('Promise client: release notes between the first and latest commit', async () => {
  const transport = createProxyTransport({ baseUrl: 'http://backend.local/api/artifacts', fetch: inProcessFetch('alice') });
  const client = createReadOnlyArtifactsClient({ transport });
  const repo = client.repo('tenant-a', 'storefront');
  const { items: commits } = await repo.commits();
  const first = commits.at(-1);
  const head = commits[0];
  if (!first || !head) {
    throw new Error('fixture has no commits');
  }
  const diff = await repo.compareCommits(first.hash, head.hash);
  const notes = [
    `## ${head.hash.slice(0, 7)}`,
    ...commits.slice(0, -1).map((c) => `- ${c.message} (${c.author.name})`),
    '',
    ...diff.files.map((f) => `- ${f.status}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`),
  ].join('\n');

  expect(notes).toContain('- Move discounts to pricing module and refresh logo (Demo Agent)');
  expect(notes).toContain('- renamed: src/legacy/discounts.ts → src/pricing/discounts.ts');
  expect(notes).toContain('- added: src/generated/catalog.ts');
  expect(notes).toContain('- modified: assets/logo.png');
  expect(diff.files.find((f) => f.path === 'assets/logo.png')?.isBinary).toBe(true);
});

test('Effect client: paginates a 250-commit history', async () => {
  const layer = makeArtifactsReaderLayer().pipe(
    provideLayer(makeProxyTransportLayer({ baseUrl: 'http://backend.local/api/artifacts', fetch: inProcessFetch('alice') }))
  );
  const program = gen(function* () {
    const artifacts = yield* ArtifactsReader;
    const pages: ArtifactCommit[] = [];
    let ref: string | undefined;
    while (pages.length < 1000) {
      const page: PaginatedResult<ArtifactCommit> = yield* artifacts.listCommits('tenant-a', 'long-history', { ref, limit: 100, offset: pages.length });
      if (!page.items.length) {break;}
      ref ??= page.items[0]?.hash;
      pages.push(...page.items);
      if (!page.hasMore) {break;}
    }
    return pages;
  });
  const commits = await runPromise(provideEffect(program, layer));
  expect(commits).toHaveLength(250);
  expect(commits[0]?.message).toBe('Commit 250');
  expect(commits.at(-1)?.message).toBe('Commit 1');
});

test('a reader pinned to history keeps its file list and bytes when a newer revision opens', async () => {
  const layer = makeArtifactsReaderLayer().pipe(
    provideLayer(makeProxyTransportLayer({ baseUrl: 'http://backend.local/api/artifacts', fetch: inProcessFetch('alice') }))
  );
  const run = gen(function* () {
    const sdk = yield* ArtifactsReader;
    const { items } = yield* sdk.listCommits('tenant-a', 'storefront');
    const old = items.at(-1);
    const head = items[0];
    if (!old || !head) {throw new Error('Missing history');}
    const first = yield* readerAt(sdk, 'tenant-a', 'storefront', old);
    const latest = yield* readerAt(sdk, 'tenant-a', 'storefront', head);
    expect(yield* first.paths()).toContain('src/legacy/discounts.ts');
    expect(yield* latest.paths()).toContain('src/pricing/discounts.ts');
    expect((yield* first.file('src/legacy/discounts.ts')).file.contents).toContain('0.1');
    expect(first.ref).toBe(old.hash);
  });
  await runPromise(provideEffect(run, layer));
});
