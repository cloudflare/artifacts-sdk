// Runs in a temp project that installed the packed tarball (see check-packed.mjs),
// so it tests dist/ the way an app gets it: every entry from node_modules.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><div id="root"></div>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { ArtifactsNotFoundError, createArtifactsClient } = await import('@cloudflare/artifacts');
const { createMockArtifactsTransport } = await import('@cloudflare/artifacts/mock');
const { ArtifactsProvider, useArtifactsLoaders, useCreateFromTemplate, useRepo, useReposAcross } = await import('@cloudflare/artifacts/react');
const { createArtifactsHandler } = await import('@cloudflare/artifacts/server');
const { createArtifactsQueries, createArtifactsStore } = await import('@cloudflare/artifacts/store');
const { act, createElement, useEffect, version: reactVersion } = await import('react');
const { createRoot } = await import('react-dom/client');

const NS = 'acme-agents';
const client = createArtifactsClient({
  transport: createMockArtifactsTransport({ latencyMs: 0 }),
  engine: { allowTemplateUrl: { hosts: ['github.com'] } },
});

// Independently import the capability services from the packed subpaths.
const { createReadOnlyArtifactsClient } = await import('@cloudflare/artifacts/server');
const { ArtifactsReader, makeArtifactsReaderLayer, makeTransportLayer } = await import('@cloudflare/artifacts/effect');
const { Effect, Layer } = await import('effect');
const readTransport = createMockArtifactsTransport({ latencyMs: 0 });
const viewer = createReadOnlyArtifactsClient({ transport: readTransport });
const handle = viewer.repo(NS, 'agent-checkout-app');
assert.equal('tokens' in handle, false);
assert.equal('effect' in viewer, false);
assert.equal((await handle.get()).name, 'agent-checkout-app');
const pinned = await handle.snapshot();
assert.equal((await pinned.listCommits({ limit: 1 })).items[0].hash, pinned.hash);
assert.equal('tokens' in pinned, false);
const reads = makeArtifactsReaderLayer().pipe(Layer.provide(makeTransportLayer(readTransport)));
const program = Effect.gen(function* () {
  const reader = yield* ArtifactsReader;
  assert.equal('createRepo' in reader, false);
  const view = yield* reader.snapshot(NS, 'agent-checkout-app');
  assert.equal(view.hash, pinned.hash);
  return yield* reader.getRepo(NS, 'agent-checkout-app');
});
assert.equal((await Effect.runPromise(program.pipe(Effect.provide(reads)))).name, 'agent-checkout-app');

// The store without React: it runs a definition, and its errors are the main entry's classes.
const store = createArtifactsStore();
const queries = createArtifactsQueries(client);
assert.equal((await store.fetch(queries.repo(NS, 'agent-checkout-app'))).name, 'agent-checkout-app');
assert.equal(store.getSnapshot(queries.repo(NS, 'agent-checkout-app').key).data?.name, 'agent-checkout-app');
let storeError;
try {
  await store.fetch(queries.repo(NS, 'missing-repo'));
} catch (error) {
  storeError = error;
}
assert.ok(storeError instanceof ArtifactsNotFoundError, 'store error is an ArtifactsNotFoundError');
store.dispose();

const latest = {};
function Probe({ repo }) {
  // No namespace here: the hooks and loaders read the provider's.
  const state = { repo: useRepo({ repo }), template: useCreateFromTemplate(), loaders: useArtifactsLoaders() };
  useEffect(() => {
    Object.assign(latest, state);
  });
  return null;
}

const root = createRoot(document.getElementById('root'));
const show = (repo) => act(async () => root.render(createElement(ArtifactsProvider, { client, namespace: NS }, createElement(Probe, { repo }))));
const settle = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 20);
      })
  );

// A hook error made by the core is the same class the main entry exports.
await show('missing-repo');
await settle();
const missing = latest.repo.error;
assert.ok(missing, 'useRepo of a missing repo has an error');
assert.equal(missing.status, 404);
assert.equal(missing.isNotFound, true);
assert.ok(missing instanceof ArtifactsNotFoundError, 'hook error is an ArtifactsNotFoundError');

// A refetch that answers 404 drops the repo the hook showed before.
await show('agent-checkout-app');
await settle();
assert.equal(latest.repo.data?.name, 'agent-checkout-app');
assert.equal((await latest.loaders.repo({ namespace: '', repo: 'agent-checkout-app' })).name, 'agent-checkout-app');
await client.deleteRepo(NS, 'agent-checkout-app');
await act(async () => latest.repo.refetch());
await settle();
assert.equal(latest.repo.error?.status, 404);
assert.equal(latest.repo.data, undefined, 'a 404 refetch clears the data');

// A template as the templates guide types it (with the app's id and name)
// imports, and the hook names a failure: the name is taken.
const starter = { id: 'hello', name: 'Hello Worker', url: 'https://github.com/cloudflare/worker-template', depth: 1 };
await act(async () => {
  await latest.template.mutate({ repo: 'from-starter', template: starter });
});
assert.equal(latest.template.data?.repo.name, 'from-starter');
assert.equal(latest.template.data?.outcome, 'confirmed');
assert.equal(latest.template.data?.refsStatus, 'available');
await act(async () => {
  await latest.template.mutate({ repo: 'edge-auth-worker', template: starter }).catch(() => undefined);
});
assert.equal(latest.template.error?.status, 409);
assert.equal(latest.template.failure, 'name_taken');

// Repos across namespaces from a browser client, through a handler that opens
// the namespace list with filterNamespaces and trims each repo list. A plain
// JavaScript rule map may leave resources out; the handler refuses them.
const lists = { namespaces: { GET: true }, repos: { GET: true } };
const handler = createArtifactsHandler({
  transport: createMockArtifactsTransport({ latencyMs: 0 }),
  authorize: lists,
  filterNamespaces: (_request, namespaces) => namespaces.filter((ns) => ns.namespace === NS),
  filterRepos: (_request, repos) => repos.filter((repo) => repo.name === 'edge-auth-worker'),
});
const browser = createArtifactsClient({ baseUrl: 'https://app.test', fetch: async (input, init) => handler(new Request(input, init)) });
let across;
function Across() {
  const state = useReposAcross({ scope: 'all' });
  useEffect(() => {
    across = state;
  });
  return null;
}
await act(async () => root.render(createElement(ArtifactsProvider, { client: browser }, createElement(Across))));
await settle();
assert.deepEqual(
  across.data?.items.map((repo) => `${repo.namespace}/${repo.name}`),
  [`${NS}/edge-auth-worker`]
);
// An option the handler does not know is an error, not ignored.
assert.throws(() => createArtifactsHandler({ transport: createMockArtifactsTransport(), authorize: lists, filterNamespace: () => [] }), TypeError);

await act(async () => root.unmount());
process.stdout.write(`packed package on React ${reactVersion}: store, hook errors, provider namespace, loaders, 404 refetch, template failure, repos across namespaces and option keys ok\n`);
// Unused queries keep a 5-minute collection timer.
process.exit(0);
