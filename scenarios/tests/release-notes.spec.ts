import { expect, test } from '@playwright/test';
import { gen, provide as provideEffect, runPromise } from 'effect/Effect';
import { provide as provideLayer } from 'effect/Layer';
import { createArtifactsClient } from '@cloudflare/artifacts';
import { ArtifactsService, makeArtifactsLayer, makeProxyTransportLayer } from '@cloudflare/artifacts/effect';
import { SCENARIO_USER_HEADER, createScenarioHandler } from '../server/scenarioServer';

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
  const client = createArtifactsClient({ baseUrl: 'http://backend.local/api/artifacts', fetch: inProcessFetch('alice') });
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
  const layer = makeArtifactsLayer().pipe(
    provideLayer(makeProxyTransportLayer({ baseUrl: 'http://backend.local/api/artifacts', fetch: inProcessFetch('alice') }))
  );
  const program = gen(function* () {
    const artifacts = yield* ArtifactsService;
    const pages = [];
    for (let offset = 0; ; offset += 100) {
      const page = yield* artifacts.listCommits('tenant-a', 'long-history', { limit: 100, offset });
      pages.push(...page.items);
      if (!page.hasMore) {
        break;
      }
    }
    return pages;
  });
  const commits = await runPromise(provideEffect(program, layer));
  expect(commits).toHaveLength(250);
  expect(commits[0]?.message).toBe('Commit 250');
  expect(commits.at(-1)?.message).toBe('Commit 1');
});
