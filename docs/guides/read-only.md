# Give a caller only the Artifacts operations it needs

A file viewer needs repository data. It has no reason to create a repository
or list its access tokens. Authorize the viewer first, then choose the
narrowest object that can do the work.

## One Worker binding

```ts
import { createReadOnlyArtifactsClient } from '@cloudflare/artifacts/server';

const repositories = createReadOnlyArtifactsClient({ binding: env.ARTIFACTS });
const page = await repositories.listRepos({ limit: 20 });
const app = repositories.repo('app');
const refs = await app.refs();
const readme = await app.fileText({
  ref: 'HEAD',
  path: 'README.md',
  maxBytes: 64 * 1024,
});
```

A single binding fixes the namespace. Use `repositories.listRefs('app')`
or `app.refs()`. Both objects expose just the reads at their scope. The
client and handles are frozen and have no mutation methods, token API,
underlying transport or full Effect client.

The binding only needs `list` and `get`. Its repository handles can implement
`ReadOnlyArtifactsWorkerRepo` without implementing token or write methods.
The SDK disposes temporary handles after each operation. If an adapter
returns `null` for a missing repository, the reader reports a 404.

A read-only binding transport rejects writes and token routes with 403,
even if given to a full client.

For a viewer that should stay on one commit, pass a [snapshot](snapshots.md).

```ts
const snapshot = await app.snapshot('refs/heads/main');
const files = await snapshot.listFilePaths({ maxEntries: 500 });
```

If your application needs to enforce hard limits, wrap the snapshot with the
[bounded reader](https://github.com/cloudflare/artifacts-sdk/blob/main/scenarios/server/snapshot.ts).

## Several bindings or a transport

Use the namespace-first form with Kumo loaders or existing client calls.

```ts
import { createArtifactsLoaders } from '@cloudflare/artifacts';
import { createReadOnlyArtifactsClient } from '@cloudflare/artifacts/server';

const reader = createReadOnlyArtifactsClient({
  namespaces: { 'acme-agents': env.ARTIFACTS },
});
const refs = await reader.listRefs('acme-agents', 'app');
const loaders = createArtifactsLoaders(reader, { namespace: 'acme-agents' });
```

You can also pass `{ transport }` for REST, a proxy, the mock or another
trusted transport. Use one source per client. Construct the reader inside
the request and keep the binding and credentials in trusted server code.

## Effect services

A job declares the service it needs. Provide its transport privately to
the layer so the job cannot obtain the full transport from the layer.

```ts
import { Effect, Layer } from 'effect';
import {
  ArtifactsReader,
  makeArtifactsReaderLayer,
  makeTransportLayer,
} from '@cloudflare/artifacts/effect';
import { createReadOnlyBindingTransport } from '@cloudflare/artifacts/server';

const transport = createReadOnlyBindingTransport({
  namespaces: { 'acme-agents': env.ARTIFACTS },
});
const reads = makeArtifactsReaderLayer().pipe(
  Layer.provide(makeTransportLayer(transport)),
);

const job = Effect.gen(function* () {
  const repos = yield* ArtifactsReader;
  return yield* repos.listCommits('acme-agents', 'app', { limit: 10 });
});
const history = await Effect.runPromise(job.pipe(Effect.provide(reads)));
```

| Service | Layer | Operations |
| --- | --- | --- |
| `ArtifactsReader` | `makeArtifactsReaderLayer()` | Repository and namespace reads, refs, files, history and diffs |
| `ArtifactsWriter` | `makeArtifactsWriterLayer()` | Namespace and repository mutations, including fork, import and templates |
| `ArtifactsTokenIssuer` | `makeArtifactsTokenIssuerLayer()` | Create, list and revoke repository tokens |

For an administrative program that needs several services, combine only
those layers with `Layer.mergeAll` and supply a transport with the required
permissions. Use the existing `ArtifactsService`
when a program deliberately requires the full API.

Creating, importing or forking a repository can issue a write token
upstream. The writer returns only the repository receipt, including the
object count when present on a fork. Use the token service for explicit
credential management.

### Alchemy v2

When using Alchemy's `@alchemy.run/cloudflare/Artifacts`, resolve
`ReadNamespace` with `ReadNamespaceBinding`. Inside the request, use
`const binding = yield* client.raw` and pass that binding to
`createReadOnlyBindingTransport` in the example above. The Alchemy client
still exposes the raw Worker binding. Give the job only the SDK reader
layer and keep the Alchemy client in the Worker.

## What the caller can rely on

- Native ref discovery is required on built-in binding and REST transports.
  If the native method is unavailable, the read fails with 503. The reader
  never asks those transports to mint a temporary Git token. An operation
  that resolves `HEAD` or a qualified ref can require ref discovery too.
- A proxy controls its own credentials. Configure `refsFallback: 'none'`
  on the [server handler](proxy-worker.md) when that guarantee must extend
  through the proxy. A custom transport owns its internal behavior.
- Restrict which namespaces and repos a caller may access before passing
  it any reader. The SDK restricts operations. Your application still owns
  authorization, and code with independent access to a raw binding or
  token can exercise its original permissions.
