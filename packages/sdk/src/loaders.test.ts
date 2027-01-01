import { describe, expect, it } from 'vite-plus/test';
import { allowAll, everyRoute } from './authorize.test-helpers.js';
import { createArtifactsClient } from './client.js';
import { ArtifactsIsDirectoryError, ArtifactsNotFoundError, ArtifactsRefNotFoundError, ArtifactsUnauthorizedError } from './errors.js';
import { createArtifactsLoaders } from './loaders.js';
import { createMockArtifactsTransport } from './mock/index.js';
import type { MockRepoFixture } from './mock/index.js';
import { createArtifactsHandler } from './server/index.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const site: MockRepoFixture = {
  commits: [
    { message: 'init', files: { 'README.md': '# v0', 'notes.md': 'notes', 'docs/guide/README.md': '# Guide', 'logo.png': PNG } },
    { message: 'move notes', files: { 'README.md': '# v1', 'docs/notes.md': 'notes', 'docs/guide/README.md': '# Guide', 'logo.png': PNG } },
  ],
  branches: { 'feature/x': { from: 0, commits: [{ message: 'feat', files: { 'README.md': '# v0', 'feature.txt': 'x' } }] } },
};

/** Loaders on a proxy client in front of the mock, with every request path it sent. */
function setup(namespace: string | null = 'acme', denied?: string) {
  const mock = createMockArtifactsTransport({
    includeDefaultData: false,
    latencyMs: 0,
    repos: { acme: { site, empty: { commits: [] } }, beta: { site } },
  });
  const handler = createArtifactsHandler({ transport: mock, authorize: everyRoute((_request, route) => route.namespace !== denied) });
  const paths: Array<string> = [];
  const client = createArtifactsClient({
    baseUrl: 'https://app.example.com',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      paths.push(new URL(request.url).pathname);
      return handler(request);
    },
  });
  return { client, paths, loaders: createArtifactsLoaders(client, namespace === null ? {} : { namespace }) };
}

describe('createArtifactsLoaders', () => {
  it('reads a repo the way the Artifacts block does', async () => {
    const { loaders } = setup();
    const target = { namespace: '', repo: 'site' };
    const refs = await loaders.refs(target);
    expect(refs.defaultBranch).toBe('main');
    const tip = refs.branches.find((ref) => ref.name === 'main')!.hash;

    expect((await loaders.tree({ ...target, ref: '', path: '' })).map((entry) => entry.name)).toEqual(['docs', 'logo.png', 'README.md']);
    expect((await loaders.tree({ ...target, ref: 'feature/x', path: '' })).map((entry) => entry.name)).toContain('feature.txt');
    expect(await loaders.paths({ ...target, ref: '' })).toEqual(['docs/guide/README.md', 'docs/notes.md', 'logo.png', 'README.md']);

    const readme = await loaders.file({ ...target, ref: 'main', path: 'docs/guide/README.md' });
    expect(readme).toMatchObject({ path: 'docs/guide/README.md', ref: tip, file: { contents: '# Guide' }, isBinary: false });
    expect(readme.url).toBe(`https://app.example.com/namespaces/acme/repos/site/raw/${tip}/docs/guide/README.md`);
    expect(await loaders.file({ ...target, ref: '', path: 'logo.png' })).toMatchObject({ isBinary: true, file: { contents: '' } });

    const history = await loaders.commits({ ...target, ref: '', offset: 0 });
    expect(history.items.map((commit) => commit.message)).toEqual(['move notes', 'init']);
    expect(history).not.toHaveProperty('cursor');
    const root = history.items[1]!.hash;

    const detail = await loaders.commit({ ...target, hash: tip });
    expect(detail).toMatchObject({ parent: { hash: root }, truncated: false, omittedFiles: 0, parentMissing: false });
    expect(detail.files).toEqual(
      expect.arrayContaining([
        { path: 'docs/notes.md', oldPath: 'notes.md', status: 'renamed' },
        { path: 'README.md', status: 'modified' },
      ])
    );
    const first = await loaders.commit({ ...target, hash: root });
    expect(first.parent).toBeNull();
    expect(first.files?.every((file) => file.status === 'added')).toBe(true);
  });

  it('tells an empty repo from a missing ref, a missing repo and a folder opened as a file', async () => {
    const { loaders } = setup();
    const empty = { namespace: 'acme', repo: 'empty' };
    expect(await loaders.refs(empty)).toEqual({ defaultBranch: null, branches: [], tags: [] });
    expect(await loaders.tree({ ...empty, ref: '', path: '' })).toEqual([]);
    expect(await loaders.paths({ ...empty, ref: 'main' })).toEqual([]);
    expect(await loaders.tree({ ...empty, ref: 'refs/heads/main', path: '' })).toEqual([]);
    expect(await loaders.commits({ ...empty, ref: '', offset: 0 })).toEqual({ items: [], hasMore: false });

    const site = { namespace: 'acme', repo: 'site' };
    for (const read of [
      loaders.tree({ ...site, ref: 'nope', path: '' }),
      loaders.file({ ...site, ref: 'f'.repeat(40), path: 'README.md' }),
    ]) {
      const failure: unknown = await read.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ArtifactsRefNotFoundError);
      expect(failure).toBeInstanceOf(ArtifactsNotFoundError);
    }

    const gone: unknown = await loaders.tree({ namespace: 'acme', repo: 'gone', ref: '', path: '' }).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(ArtifactsNotFoundError);
    expect(gone).not.toBeInstanceOf(ArtifactsRefNotFoundError);

    // The upstream 404's envelope stays on the narrower error.
    await expect(loaders.file({ ...site, ref: '', path: 'docs/guide' })).rejects.toMatchObject({ name: 'ArtifactsIsDirectoryError', status: 404, code: 10_200 });
    await expect(loaders.file({ ...site, ref: '', path: '' })).rejects.toBeInstanceOf(ArtifactsIsDirectoryError);
    const missing: unknown = await loaders.file({ ...site, ref: '', path: 'docs/nope.md' }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ArtifactsNotFoundError);
    expect(missing).not.toBeInstanceOf(ArtifactsIsDirectoryError);
  });

  it('returns empty log pages without probing refs and propagates repository errors', async () => {
    const { loaders, paths } = setup('acme', 'beta');
    const target = { namespace: 'acme', repo: 'site' };
    for (const [ref, offset] of [['nope', 0], ['deadbeef', 10], ['main', 10], ['f'.repeat(40), 0]] as const) {
      await expect(loaders.commits({ ...target, ref, offset })).resolves.toEqual({ items: [], hasMore: false });
    }
    expect(paths.map((path) => path.split('/').pop())).toEqual(['log', 'log', 'log', 'log']);
    for (const ref of ['nope', 'refs/tags/nope']) {
      await expect(loaders.commits({ ...target, repo: 'gone', ref, offset: 0 })).rejects.toMatchObject({ status: 404 });
      await expect(loaders.commits({ ...target, namespace: 'beta', ref, offset: 0 })).rejects.toMatchObject({ status: 403 });
    }
  });

  it('never substitutes a same-named tag when a pinned commit is missing', async () => {
    const hash = 'f'.repeat(40);
    const transport = createMockArtifactsTransport({
      latencyMs: 0,
      repos: { acme: { site: { ...site, tags: { [hash]: 0 } } } },
    });
    const loaders = createArtifactsLoaders(createArtifactsClient({ transport }));
    const target = { namespace: 'acme', repo: 'site', path: 'README.md' };
    await expect(loaders.file({ ...target, ref: hash })).rejects.toBeInstanceOf(ArtifactsRefNotFoundError);
    expect((await loaders.file({ ...target, ref: `refs/tags/${hash}` })).file.contents).toBe('# v0');
  });

  it('reads again on every call and passes aborts through', async () => {
    const { loaders, paths } = setup();
    const at = { namespace: 'acme', repo: 'site', ref: 'main', path: 'docs' };
    await loaders.tree(at);
    await loaders.tree(at);
    expect(paths.filter((path) => path.endsWith('/log'))).toHaveLength(2);

    const controller = new AbortController();
    controller.abort();
    await expect(loaders.tree(at, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reads a qualified branch at its new tip right after a push', async () => {
    const pushed: MockRepoFixture = { commits: [...site.commits, { message: 'push', files: { 'README.md': '# v2' } }] };
    const handlers = [site, pushed].map((fixture) =>
      createArtifactsHandler({
        transport: createMockArtifactsTransport({ includeDefaultData: false, latencyMs: 0, repos: { acme: { site: fixture } } }),
        authorize: allowAll,
      })
    );
    let current = handlers[0]!;
    const loaders = createArtifactsLoaders(
      createArtifactsClient({ baseUrl: 'https://app.example.com', fetch: async (input, init) => current(new Request(input, init)) }),
      { namespace: 'acme' }
    );
    const readme = { namespace: '', repo: 'site', ref: 'refs/heads/main', path: 'README.md' };
    expect((await loaders.file(readme)).file.contents).toBe('# v1');
    current = handlers[1]!;
    expect((await loaders.file(readme)).file.contents).toBe('# v2');
    expect((await loaders.commits({ ...readme, offset: 0 })).items[0]?.message).toBe('push');
  });

  it('caps a file read at 4 MiB unless maxBytes says otherwise', async () => {
    const big: MockRepoFixture = { commits: [{ message: 'big', files: { 'big.txt': 'x'.repeat(4 * 1024 * 1024 + 1) } }] };
    const transport = createMockArtifactsTransport({ includeDefaultData: false, latencyMs: 0, repos: { acme: { big } } });
    const at = { namespace: 'acme', repo: 'big', ref: '', path: 'big.txt' };
    await expect(createArtifactsLoaders(createArtifactsClient({ transport })).file(at)).rejects.toMatchObject({ status: 413, message: expect.stringContaining('maxBytes') });
    const raised = createArtifactsLoaders(createArtifactsClient({ transport }), { maxBytes: 8 * 1024 * 1024 });
    expect((await raised.file(at)).size).toBe(4 * 1024 * 1024 + 1);
  });

  it('lists and searches repos across namespaces, and falls back to the default namespace', async () => {
    const { loaders } = setup();
    const page = await loaders.repos({ namespaces: ['acme', 'beta'], offset: 0, cursor: undefined });
    expect(page.items.map((repo) => `${repo.namespace}/${repo.name}`).sort()).toEqual(['acme/empty', 'acme/site', 'beta/site']);
    expect(page).toMatchObject({ hasMore: false, totalCount: 3 });
    expect(page).not.toHaveProperty('cursor');
    expect((await loaders.repos({ namespaces: ['acme', 'beta'], query: '', offset: 0 })).items.map((repo) => `${repo.namespace}/${repo.name}`).sort()).toEqual([
      'acme/empty',
      'acme/site',
      'beta/site',
    ]);
    const viaRepos = await loaders.repos({ namespaces: ['acme', 'beta'], query: 'BETA', offset: 0 });
    expect(viaRepos).toMatchObject({ items: [{ namespace: 'beta', name: 'site' }], hasMore: false, totalCount: 1 });
    const found = await loaders.searchRepos({ namespaces: ['acme', 'beta'], query: 'BETA', offset: 0 });
    expect(found).toEqual(viaRepos);

    const fallback = setup(null);
    const defaultRepos = await fallback.loaders.repos({ namespaces: [], offset: 0 });
    expect(defaultRepos.items.map((repo) => repo.name).sort()).toEqual(['empty', 'site']);
    expect(defaultRepos.items.every((repo) => !('namespace' in repo))).toBe(true);
    const defaultSearch = await fallback.loaders.repos({ namespaces: [], query: 'sit', offset: 0 });
    expect(defaultSearch).toMatchObject({ items: [{ name: 'site' }], hasMore: false, totalCount: 1 });
    expect(defaultSearch.items.every((repo) => !('namespace' in repo))).toBe(true);
    expect((await fallback.loaders.repo({ namespace: '', repo: 'site' })).name).toBe('site');
    expect(fallback.paths).toEqual(['/namespaces/_default/repos', '/namespaces/_default/repos', '/namespaces/_default/repos/site']);

    const filteredHandler = createArtifactsHandler({
      transport: createMockArtifactsTransport({
        includeDefaultData: false,
        latencyMs: 0,
        repos: { acme: { site, secret: { commits: [] } } },
      }),
      authorize: allowAll,
      filterRepos: (_request, repos) => repos.filter((repo) => repo.name !== 'secret'),
    });
    const filteredLoaders = createArtifactsLoaders(
      createArtifactsClient({ baseUrl: 'https://app.example.com', fetch: async (input, init) => filteredHandler(new Request(input, init)) }),
      { namespace: 'acme' }
    );
    expect(await filteredLoaders.repos({ namespaces: ['acme'], query: 'sec', offset: 0 })).toMatchObject({ items: [], hasMore: false, totalCount: 0 });

    const explicit = createArtifactsLoaders(
      createArtifactsClient({
        transport: createMockArtifactsTransport({
          includeDefaultData: false,
          latencyMs: 0,
          defaultNamespace: 'beta',
          repos: { acme: { empty: { commits: [] } }, beta: { site } },
        }),
      })
    );
    expect((await explicit.repos({ namespaces: [], offset: 0 })).items.map((repo) => repo.name)).toEqual(['site']);
  });

  it('rejects a repo list when every namespace in scope fails, and drops only the failed ones otherwise', async () => {
    const { loaders } = setup('acme', 'beta');
    await expect(loaders.repos({ namespaces: ['beta'], offset: 0 })).rejects.toBeInstanceOf(ArtifactsUnauthorizedError);
    await expect(loaders.searchRepos({ namespaces: ['beta', 'nope'], query: 'site', offset: 0 })).rejects.toMatchObject({ status: 403 });
    await expect(loaders.repos({ namespaces: ['nope'], offset: 0 })).rejects.toBeInstanceOf(ArtifactsNotFoundError);
    const partial = await loaders.repos({ namespaces: ['acme', 'beta'], offset: 0 });
    expect(partial.items.map((repo) => repo.namespace)).toEqual(['acme', 'acme']);
    expect(partial).toMatchObject({ partial: true });
    expect(partial).not.toHaveProperty('errors');
    const empty = await loaders.searchRepos({ namespaces: ['acme', 'beta'], query: 'missing-repo', offset: 0 });
    expect(empty).toEqual({ items: [], hasMore: false, partial: true });
  });

  it('lists the files found so far, truncated, on a commit past the diff\'s 2,000 tree reads or 20,000 changed files', async () => {
    // The root and 2,000 folders: 2,001 reads.
    const files = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`d${index}/f.txt`, String(index)]));
    const flat = Object.fromEntries(Array.from({ length: 20_001 }, (_, index) => [`f${index}.txt`, String(index)]));
    const transport = createMockArtifactsTransport({
      includeDefaultData: false,
      latencyMs: 0,
      repos: { acme: { cap: { commits: [{ message: 'bulk', files }] }, flat: { commits: [{ message: 'bulk', files: flat }] } } },
    });
    const client = createArtifactsClient({ transport });
    const tip = (await client.listCommits('acme', 'cap', { limit: 1 })).items[0]!;
    await expect(client.getCommitDiff('acme', 'cap', tip.hash, { maxBlobBytes: 0 })).rejects.toMatchObject({ status: 413 });
    const detail = await createArtifactsLoaders(client).commit({ namespace: 'acme', repo: 'cap', hash: tip.hash });
    expect(detail.files?.length).toBeGreaterThan(1000);
    expect(detail.files?.length).toBeLessThan(2000);
    expect(detail.truncated).toBe(true);
    // Folders were left unread, so how many files were left out is not known.
    expect(detail).not.toHaveProperty('omittedFiles');
    const flatTip = (await client.listCommits('acme', 'flat', { limit: 1 })).items[0]!;
    expect(await createArtifactsLoaders(client).commit({ namespace: 'acme', repo: 'flat', hash: flatTip.hash })).toMatchObject({ truncated: true, omittedFiles: 1 });
  });

  it('lists every changed file on a commit with more than 300 files', async () => {
    const files = Object.fromEntries(Array.from({ length: 305 }, (_, index) => [`file-${String(index).padStart(3, '0')}.txt`, String(index)]));
    const transport = createMockArtifactsTransport({
      includeDefaultData: false,
      latencyMs: 0,
      repos: { acme: { wide: { commits: [{ message: 'bulk', files }] } } },
    });
    const client = createArtifactsClient({ transport });
    const loaders = createArtifactsLoaders(client, { namespace: 'acme' });
    const tip = (await client.listCommits('acme', 'wide', { limit: 1 })).items[0]!;
    const detail = await loaders.commit({ namespace: 'acme', repo: 'wide', hash: tip.hash });
    expect(detail.files).toHaveLength(305);
    expect(detail).toMatchObject({ truncated: false, omittedFiles: 0 });
  });
});

describe('diff loaders', () => {
  it('returns a commit diff with contents and patches, the same on the mock as through a proxy, within options.diff', async () => {
    const { client, loaders } = setup();
    const tip = (await loaders.refs({ namespace: '', repo: 'site' })).branches.find((ref) => ref.name === 'main')!.hash;
    const diff = await loaders.commitDiff({ namespace: '', repo: 'site', hash: tip });
    expect(diff).toMatchObject({ parentMissing: false, truncated: false, omittedFiles: 0, stats: { filesChanged: 2, additions: 1, deletions: 1 } });
    expect(diff.parent?.message).toBe('init');
    const readme = diff.files.find((file) => file.path === 'README.md')!;
    expect(readme).toMatchObject({ status: 'modified', kind: 'text', oldFile: { contents: '# v0' }, newFile: { contents: '# v1' } });
    expect(readme.patch).toContain('@@ -1,1 +1,1 @@\n-# v0');
    expect(readme).not.toHaveProperty('oldPath');
    expect(diff.files.find((file) => file.path === 'docs/notes.md')).toMatchObject({ oldPath: 'notes.md', status: 'renamed' });

    const onMock = createArtifactsLoaders(createArtifactsClient({ transport: createMockArtifactsTransport({ includeDefaultData: false, latencyMs: 0, repos: { acme: { site } } }) }), { namespace: 'acme' });
    expect(await onMock.commitDiff({ namespace: '', repo: 'site', hash: tip })).toEqual(diff);

    const capped = createArtifactsLoaders(client, { namespace: 'acme', diff: { maxFiles: 1, maxBlobBytes: 2, maxCommits: 1 } });
    const first = await capped.commitDiff({ namespace: '', repo: 'site', hash: tip });
    expect(first).toMatchObject({ truncated: true, omittedFiles: 1, files: [{ path: 'docs/notes.md', kind: 'too_large' }] });
    await expect(createArtifactsLoaders(client, { namespace: 'acme', diff: { maxTreeReads: 1 } }).commitDiff({ namespace: '', repo: 'site', hash: tip })).rejects.toMatchObject({ status: 413 });
  });

  it('compares from the merge base by default, and tree against tree in commit mode', async () => {
    const { client, loaders } = setup();
    const target = { namespace: '', repo: 'site' };
    const refs = await loaders.refs(target);
    const main = refs.branches.find((ref) => ref.name === 'main')!.hash;
    const feature = refs.branches.find((ref) => ref.name === 'feature/x')!.hash;

    const pr = await loaders.compare({ ...target, base: '', head: 'refs/heads/feature/x' });
    expect(pr).toMatchObject({ mergeBase: { message: 'init' }, base: { message: 'init' }, baseTip: { hash: main }, head: { hash: feature } });
    expect(pr.commits?.map((commit) => commit.message)).toEqual(['feat']);
    expect(pr.files.find((file) => file.path === 'feature.txt')).toMatchObject({ status: 'added', newFile: { contents: 'x' } });
    expect(pr.files.some((file) => file.path === 'README.md')).toBe(false);

    const direct = await loaders.compare({ ...target, base: 'main', head: feature, mode: 'commit' });
    expect(direct).toMatchObject({ base: { hash: main }, head: { hash: feature } });
    expect(direct).not.toHaveProperty('mergeBase');
    expect(direct.files.find((file) => file.path === 'README.md')).toMatchObject({ status: 'modified', additions: 1, deletions: 1 });

    // `maxCommits` reaches the branch compare only.
    const capped = createArtifactsLoaders(client, { namespace: 'acme', diff: { maxFiles: 1, maxCommits: 1 } });
    expect(await capped.compare({ ...target, base: main, head: feature, mode: 'commit' })).toMatchObject({ truncated: true, omittedFiles: direct.files.length - 1 });
    await expect(capped.compare({ ...target, base: main, head: feature })).rejects.toMatchObject({ status: 422 });

    for (const side of ['nope', 'f'.repeat(40), 'refs/tags/nope']) {
      await expect(loaders.compare({ ...target, base: main, head: side })).rejects.toBeInstanceOf(ArtifactsRefNotFoundError);
    }
    const empty: unknown = await loaders.compare({ namespace: '', repo: 'empty', base: '', head: 'main' }).catch((error: unknown) => error);
    expect(empty).toBeInstanceOf(ArtifactsNotFoundError);
    expect(empty).not.toBeInstanceOf(ArtifactsRefNotFoundError);

    const controller = new AbortController();
    controller.abort();
    await expect(loaders.compare({ ...target, base: '', head: 'feature/x' }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(loaders.commitDiff({ ...target, hash: main }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
