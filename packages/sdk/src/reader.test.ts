import { expect, it, vi } from 'vitest';
import { createArtifactsClient, createArtifactsLoaders } from './index.js';
import { createMockArtifactsTransport } from './mock/index.js';
import {
  createCloudflareTransport, createReadOnlyArtifactsClient, createReadOnlyBindingTransport,
} from './server/index.js';
import type { ReadOnlyArtifactsWorkerBinding, ReadOnlyArtifactsWorkerRepo } from './server/index.js';

const NS = 'acme-agents';
const REPO = 'agent-checkout-app';

function fixture() {
  const dispose = vi.fn();
  const repo: ReadOnlyArtifactsWorkerRepo = {
    info: async () => ({ id: 'id', name: REPO, description: null, defaultBranch: 'main',
      createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false }),
    log: async () => [],
    listRefs: async () => ({ head: { target: 'refs/heads/main' }, refs: [{ name: 'refs/heads/main', hash: 'a'.repeat(40) }] }),
    readCommit: async () => null,
    readTree: async () => [],
    readFile: async ({ path }) => new Blob([path]),
    readBlob: async () => null,
    [Symbol.dispose]: dispose,
  };
  const binding: ReadOnlyArtifactsWorkerBinding = {
    list: vi.fn(async () => ({ repos: [await repo.info()], total: 1 })),
    get: vi.fn(async () => repo),
  };
  return { binding, repo, dispose };
}

it('uses only list/get on a namespace and gives out frozen, read-only handles', async () => {
  const { binding, dispose } = fixture();
  const reader = createReadOnlyArtifactsClient({ binding });
  const { listRepos, listRefs } = reader;
  expect((await listRepos()).items[0]?.name).toBe(REPO);
  expect((await listRefs(REPO)).defaultBranch).toBe('main');
  const repo = reader.repo(REPO);
  expect((await repo.get()).name).toBe(REPO);
  expect(await repo.fileText({ ref: 'main', path: 'file.txt' })).toBe('file.txt');
  expect((await repo.refs()).defaultBranch).toBe('main');
  expect(dispose).toHaveBeenCalledTimes(4);
  expect(Object.isFrozen(reader)).toBe(true);
  expect(Object.isFrozen(repo)).toBe(true);
  for (const name of ['createRepo', 'deleteRepo', 'importRepo', 'forkRepo', 'createFromTemplate', 'createToken',
    'listTokens', 'revokeToken', 'transport', 'effect', 'createNamespace', 'deleteNamespace']) {
    expect(reader).not.toHaveProperty(name);
  }
  for (const name of ['fork', 'delete', 'import', 'createFromTemplate', 'tokens']) {
    expect(repo).not.toHaveProperty(name);
  }
  const controller = new AbortController();
  controller.abort();
  await expect(repo.get({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(dispose).toHaveBeenCalledTimes(4);
});

it('returns a 404 when an adapter has no repo handle to dispose', async () => {
  const { binding } = fixture();
  const reader = createReadOnlyArtifactsClient({ binding: { ...binding, get: async () => null } });
  await expect(reader.getRepo('absent')).rejects.toMatchObject({ status: 404 });
});

it('denies writes and token reads at the binding boundary even with a full client', async () => {
  const { binding, repo } = fixture();
  const mint = vi.fn();
  const full = { ...binding, get: vi.fn(async () => ({ ...repo, createToken: mint })), delete: vi.fn() };
  const transport = createReadOnlyBindingTransport({ namespaces: { [NS]: full } });
  const client = createArtifactsClient({ transport });
  await expect(client.createRepo(NS, { name: 'new-repo' })).rejects.toMatchObject({ status: 403 });
  await expect(client.importRepo(NS, REPO, { url: 'https://example.test/repo' })).rejects.toMatchObject({ status: 403 });
  await expect(client.forkRepo(NS, REPO, { name: 'forked' })).rejects.toMatchObject({ status: 403 });
  await expect(client.deleteRepo(NS, REPO)).rejects.toMatchObject({ status: 403 });
  await expect(client.listTokens(NS, REPO)).rejects.toMatchObject({ status: 403 });
  await expect(client.createToken(NS, { repo: REPO, scope: 'read' })).rejects.toMatchObject({ status: 403 });
  await expect(transport.request({ method: 'GET', path: '/namespaces/acme-agents/repos/demo/%74okens' })).rejects.toMatchObject({ status: 403 });
  expect(full.get).not.toHaveBeenCalled();
  expect(full.delete).not.toHaveBeenCalled();
  expect(mint).not.toHaveBeenCalled();
  delete repo.listRefs;
  const reader = createReadOnlyArtifactsClient({ binding: full, engine: { maxRetries: 0 } });
  await expect(reader.repo(REPO).refs()).rejects.toMatchObject({ status: 503 });
  expect(mint).not.toHaveBeenCalled();
});

it('works with loaders and preserves the namespace supplied to a read', async () => {
  const transport = createMockArtifactsTransport({ latencyMs: 0 });
  const reader = createReadOnlyArtifactsClient({ transport });
  const loaders = createArtifactsLoaders(reader, { namespace: NS });
  expect((await loaders.repo({ namespace: NS, repo: REPO })).name).toBe(REPO);
  expect((await reader.repo(NS, REPO).get()).name).toBe(REPO);
  expect((await reader.listRepos(NS)).items.length).toBeGreaterThan(0);
  expect(reader).not.toHaveProperty('effect');
  expect(reader).not.toHaveProperty('transport');
  expect(reader.repo(NS, REPO)).not.toHaveProperty('tokens');
});

it('forces native refs for readers over the default REST transport', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 503 }));
  const transport = createCloudflareTransport({ accountId: 'example', apiToken: 'fixture', fetch });
  const engine = { maxRetries: 0 };
  await expect(createReadOnlyArtifactsClient({ transport, engine }).listRefs(NS, REPO)).rejects.toMatchObject({ status: 503 });
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
});

it('rejects a conflicting fallback policy and ambiguous inputs at construction', () => {
  const { binding } = fixture();
  const namespaces = { [NS]: binding };
  const ambiguous = { binding, namespaces };
  expect(() => createReadOnlyArtifactsClient(ambiguous)).toThrow('namespaces');
  const options = { namespaces, refsFallback: 'git' };
  expect(() => createReadOnlyBindingTransport(options)).toThrow('refsFallback');
  expect(() => createReadOnlyArtifactsClient(options)).toThrow('refsFallback');
});
