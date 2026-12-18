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

A repo handle can read any revision or file in that repo. To restrict an
agent to one revision and bounded reads, pass the smaller view in the
[snapshot example](https://github.com/cloudflare/artifacts-sdk/blob/main/scenarios/server/snapshot.ts).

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
