import { Effect } from 'effect';
import { expect, it } from 'vite-plus/test';
import { allowAll } from './authorize.test-helpers.js';
import { createArtifactsClient } from './client.js';
import { createArtifactsLoaders } from './loaders.js';
import { createMockArtifactsTransport } from './mock/index.js';
import { createArtifactsHandler } from './server/index.js';
import { createArtifactsQueries, createArtifactsStore } from './store/index.js';

const target = { namespace: 'acme', repo: 'app' };
const branch = 'refs/heads/main';
const path = 'README.md';

// Both histories contain the same first two commits. The tag stays on the first.
function server(...versions: Array<string>) {
  const transport = createMockArtifactsTransport({
    includeDefaultData: false, latencyMs: 0,
    repos: { acme: { empty: { commits: [] }, app: {
      commits: versions.map((message) => ({ message, files: { [path]: message, [message + '.txt']: message } })),
      tags: { main: 0 },
    } } },
  });
  return createArtifactsHandler({ transport, authorize: allowAll });
}

function setup(refCacheTtlMs?: number) {
  let handler = server('one', 'two');
  const client = createArtifactsClient({
    baseUrl: 'https://viewer.example',
    ...(refCacheTtlMs !== undefined && { engine: { refCacheTtlMs } }),
    fetch: async (input, init) => handler(new Request(input, init)),
  });
  return {
    client, repo: client.repo('acme', 'app'), loaders: createArtifactsLoaders(client),
    queries: createArtifactsQueries(client),
    push: () => {handler = server('one', 'two', 'three');},
  };
}

it('distinguishes a same-named tag and branch across the proxy, Effect, loaders and store', async () => {
  const { client, repo, loaders, queries } = setup();
  const store = createArtifactsStore();
  try {
    for (const [ref, expected] of [['HEAD', 'two'], [branch, 'two'], ['refs/tags/main', 'one'], ['main', 'one']] as const) {
      const view = await repo.snapshot(ref);
      const effect = await Effect.runPromise(client.effect.snapshot('acme', 'app', ref));
      expect((await view.getFile(path)).file.contents).toBe(expected);
      expect(effect.hash).toBe(view.hash);
      expect((await loaders.file({ ...target, ref, path })).file.contents).toBe(expected);
      const file = await store.fetch(queries.file('acme', 'app', { ref, path }));
      expect(file.file.contents).toBe(expected);
    }
  } finally {
    store.dispose();
  }
});

it('keeps page two, paths, raw bytes and citations on the original commit across a push', async () => {
  const { client, repo, loaders, queries, push } = setup();
  const store = createArtifactsStore();
  try {
    const history = queries.commits('acme', 'app', { ref: branch, limit: 1 });
    const first = await store.fetch(history);
    const view = await repo.snapshot(branch);
    const open = client.effect.snapshot('acme', 'app', branch);
    const before = await Effect.runPromise(open);
    expect(first.items[0]?.hash).toBe(view.hash);
    expect((await view.listCommits({ limit: 1 })).items[0]?.message).toBe('two');
    const url = view.getRawFileUrl(path);
    expect(url).toContain('/raw/' + view.hash + '/README.md');

    push();
    const next = await store.loadMore(history);
    expect(next?.items.map((item) => item.message)).toEqual(['two', 'one']);
    expect((await view.listCommits({ offset: 1, limit: 1 })).items[0]?.message).toBe('one');
    const continued = await loaders.commits({ ...target, ref: view.hash, offset: 1 });
    expect(continued.items[0]?.message).toBe('one');
    expect(await view.listFilePaths()).toContain('two.txt');
    expect(new TextDecoder().decode((await view.getRawFile(path)).bytes)).toBe('two');
    const pinned = await loaders.file({ ...target, ref: view.hash, path });
    expect(pinned.url).toBe(url);
    expect(pinned.file.contents).toBe('two');

    // Re-reading a moving ref follows the push. Already opened snapshots stay pinned.
    expect(await repo.fileText({ ref: branch, path })).toBe('three');
    expect(await repo.fileText({ ref: 'HEAD', path })).toBe('three');
    const latest = await Effect.runPromise(open);
    expect(latest.hash).not.toBe(before.hash);
    expect((await Effect.runPromise(latest.getFile(path))).file.contents).toBe('three');
    expect((await repo.snapshot(branch)).hash).toBe(latest.hash);
    const refreshed = await store.fetch(history, { force: true });
    expect(refreshed.items.map((item) => item.message)).toEqual(['three', 'two']);
    expect((await loaders.file({ ...target, ref: branch, path })).file.contents).toBe('three');
    expect((await Effect.runPromise(before.getFile(path))).file.contents).toBe('two');
    expect(view.getRawFileUrl(path)).toBe(url);
  } finally {
    store.dispose();
  }
});

it('allows empty history without inventing a commit to pin', async () => {
  const { client, loaders, queries } = setup();
  const store = createArtifactsStore();
  try {
    const empty = { items: [], hasMore: false };
    expect(await loaders.commits({ namespace: 'acme', repo: 'empty', ref: '', offset: 0 })).toMatchObject(empty);
    expect(await store.fetch(queries.commits('acme', 'empty'))).toMatchObject(empty);
    const missing = { name: 'ArtifactsNotFoundError', status: 404 };
    await expect(client.repo('acme', 'empty').snapshot()).rejects.toMatchObject(missing);
    await expect(Effect.runPromise(client.effect.snapshot('acme', 'empty'))).rejects.toMatchObject(missing);
  } finally {
    store.dispose();
  }
});

it('returns an empty log for unresolved names but still requires a tip to open a snapshot', async () => {
  const { client, repo, loaders, queries } = setup();
  const store = createArtifactsStore();
  const empty = { items: [], hasMore: false };
  try {
    for (const ref of ['refs/heads/gone', 'refs/tags/gone', 'gone', 'deadbeef', 'f'.repeat(40)]) {
      expect(await repo.commits({ ref })).toEqual(empty);
      expect(await Effect.runPromise(client.effect.listCommits('acme', 'app', { ref }))).toEqual(empty);
      expect(await loaders.commits({ ...target, ref, offset: 0 })).toEqual(empty);
      expect(await store.fetch(queries.commits('acme', 'app', { ref }))).toMatchObject(empty);
      await expect(repo.snapshot(ref)).rejects.toMatchObject({ name: 'ArtifactsRefNotFoundError' });
    }
    await expect(client.repo('acme', 'gone').commits({ ref: branch })).rejects.toMatchObject({ status: 404 });
  } finally {
    store.dispose();
  }
});

it('keeps missing refs distinct from missing files across all four interfaces', async () => {
  const { client, repo, loaders, queries } = setup();
  const store = createArtifactsStore();
  try {
    for (const [ref, name] of [['refs/heads/gone', 'ArtifactsRefNotFoundError'], [branch, 'ArtifactsNotFoundError']] as const) {
      const input = { ref, path: 'missing.txt' };
      const expected = { status: 404, name };
      await expect(repo.file(input)).rejects.toMatchObject(expected);
      await expect(Effect.runPromise(client.effect.getFile('acme', 'app', input))).rejects.toMatchObject(expected);
      await expect(loaders.file({ ...target, ...input })).rejects.toMatchObject(expected);
      await expect(store.fetch(queries.file('acme', 'app', input))).rejects.toMatchObject(expected);
    }
  } finally {
    store.dispose();
  }
});

it.each(['promise', 'effect', 'loader', 'store'] as const)('interrupts an in-flight %s revision lookup', async (entry) => {
  let started!: (signal: AbortSignal) => void;
  const pending = new Promise<AbortSignal>((resolve) => {started = resolve;});
  const client = createArtifactsClient({
    transport: {
      request: ({ signal }) => new Promise<never>((_resolve, reject) => {
        if (!signal) {throw new Error('No abort signal for revision lookup');}
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        started(signal);
      }),
    },
  });
  const store = createArtifactsStore();
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const ref = 'main';
  try {
    function start() {
      switch (entry) {
        case 'promise': return client.repo('acme', 'app').snapshot(ref, options);
        case 'effect': return Effect.runPromise(client.effect.snapshot('acme', 'app', ref), options);
        case 'loader': return createArtifactsLoaders(client).file({ ...target, ref, path }, options);
        case 'store': return store.fetch(createArtifactsQueries(client).commits('acme', 'app', { ref }));
      }
    }
    const result = start();
    const signal = await pending;
    expect(signal.aborted).toBe(false);
    if (entry === 'store') {store.clear();} else {controller.abort();}
    if (entry === 'promise' || entry === 'loader') {
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    } else {
      await expect(result).rejects.toThrow();
    }
    expect(signal.aborted).toBe(true);
  } finally {
    store.dispose();
  }
});

it('lets the service resolve a hex branch name even when it prefixes a cached commit', async () => {
  const commits = ['old', 'new'].map((message) => ({ message, files: { [path]: message } }));
  const fixture = (name: string) => createMockArtifactsTransport({
    includeDefaultData: false, latencyMs: 0,
    repos: { acme: { app: { commits, branches: { [name]: { from: 1, commits: [] } } } } },
  });
  const seed = createArtifactsClient({ transport: fixture('seed') });
  const ref = (await seed.listCommits('acme', 'app')).items[1]!.hash.slice(0, 7);
  const client = createArtifactsClient({ transport: fixture(ref) });
  const repo = client.repo('acme', 'app');
  await repo.commits({ ref: 'main' });
  expect((await repo.commits({ ref })).items[0]?.message).toBe('new');
  expect((await repo.file({ ref, path })).file.contents).toBe('new');
  expect((await (await repo.snapshot(ref)).getFile(path)).file.contents).toBe('new');
  expect((await createArtifactsLoaders(client).file({ ...target, ref, path })).file.contents).toBe('new');
  expect((await repo.commits({ ref: 'deadbeef' })).items).toEqual([]);
  await expect(repo.commit(ref)).rejects.toMatchObject({ status: 400 });
});

it('reads the latest branch tip by default and never builds URLs from a stale list', async () => {
  const { repo, push } = setup();
  await repo.refs();
  push();
  expect((await repo.commits({ ref: branch })).items[0]?.message).toBe('three');
  expect(() => repo.rawUrl({ ref: branch, path })).toThrow(/snapshot/);
  const view = await repo.snapshot(branch);
  expect(view.getRawFileUrl(path)).toContain(view.hash);
});

it('reuses branch tips only by opt-in, while a new snapshot always reads fresh', async () => {
  const { repo, push } = setup(30_000);
  const original = await repo.snapshot(branch);
  push();
  expect(await repo.fileText({ ref: branch, path })).toBe('two');
  expect(repo.rawUrl({ ref: branch, path })).toContain(original.hash);
  const latest = await repo.snapshot(branch);
  expect(latest.hash).not.toBe(original.hash);
  expect(await repo.fileText({ ref: branch, path })).toBe('three');
});
