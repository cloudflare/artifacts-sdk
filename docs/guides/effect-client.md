# Use the Effect client

Every Promise method is an Effect v4 program underneath. Use the Effect client
for retries, interruption, typed errors and composition in servers and jobs.

## Before you begin

- `pnpm add @cloudflare/artifacts effect`: the SDK depends on Effect 4 already; add it yourself because your code imports from it.

## 1. Build a layer

```ts
import { Effect, Layer } from 'effect';
import {
  ArtifactsService,
  makeArtifactsLayer,
  makeTransportLayer,
} from '@cloudflare/artifacts/effect';
import { createBindingTransport } from '@cloudflare/artifacts/server';

const ArtifactsLayer = makeArtifactsLayer({ concurrency: 8, maxRetries: 2 }).pipe(
  Layer.provide(makeTransportLayer(createBindingTransport({ namespaces: { 'acme-agents': env.ARTIFACTS } })))
);
```

`makeTransportLayer` takes any transport: `createCloudflareTransport({ accountId, apiToken })`
from `/server` on a server, or `createMockArtifactsTransport()` in tests. In a
browser, use `makeProxyTransportLayer({ baseUrl })`.

## 2. Write a program

```ts
const releaseNotes = Effect.gen(function* () {
  const artifacts = yield* ArtifactsService;
  const pr = yield* artifacts.compareBranches('acme-agents', 'app', 'main', 'release/2.0');
  return [
    ...pr.commits.map((c) => `- ${c.message.split('\n')[0]} (${c.author.name})`),
    ...pr.files.map((f) => `- ${f.status}: ${f.path}`),
  ].join('\n');
});

const notes = await Effect.runPromise(releaseNotes.pipe(Effect.provide(ArtifactsLayer)));
```

## 3. Page through history

`listCommits` returns `{ items, hasMore }`. Page with `offset`:

```ts
const all = Effect.gen(function* () {
  const artifacts = yield* ArtifactsService;
  const commits = [];
  for (let offset = 0; ; offset += 100) {
    const page = yield* artifacts.listCommits('acme-agents', 'app', { limit: 100, offset });
    for (const commit of page.items) {
      commits.push(commit);
    }
    if (!page.hasMore) break;
  }
  return commits;
});
```

Leave out `ref` (or pass `HEAD`) for the default branch. The SDK reads
`refs/heads/…`, `refs/tags/…` and `HEAD` (for file reads) at the commit hash
the repo's ref list advertises, so a same-named tag never stands in for a
branch, and expands a short hash it knows, since Artifacts resolves none of
these ([artifacts-api.md](../artifacts-api.md), Refs). The ref list it uses is
at most 30 seconds old: after a push, call `forgetRefs(namespace, repo)` (the
store's queries do when the repo is refreshed). A read that answers 404 at a
tip from the list reads the list again, so a repo that got its first push or
was made again with another default branch is read right.

## 4. Handle errors

Every failure is an `ArtifactsError`, tagged by kind: `ArtifactsNotFoundError`,
`ArtifactsRefNotFoundError` (unknown branch, tag, or commit in a non-empty repo),
`ArtifactsIsDirectoryError` (the loaders' `file` on a folder path; client file reads
answer `ArtifactsNotFoundError`),
`ArtifactsUnauthorizedError`, `ArtifactsConflictError` and `ArtifactsRateLimitError`
are its subclasses, and anything else is `ArtifactsError` itself (`_tag: 'ArtifactsError'`).
`ArtifactsRefNotFoundError` and `ArtifactsIsDirectoryError` are 404s and also
pass `instanceof ArtifactsNotFoundError`, but `catchTag` matches `_tag` exactly:
`catchTag('ArtifactsNotFoundError')` misses a missing ref. Catch every 404 with
`catchIf((error) => error.isNotFound)`, or list each tag in `catchTags`.
`error.code` stays the numeric Artifacts API code; error kinds are in
`error.name` and `_tag`.
GETs that fail with 429, 502, 503 or 504 are retried with backoff
(`maxRetries`); mutations are never retried.

```ts
const readme = Effect.gen(function* () {
  const artifacts = yield* ArtifactsService;
  return yield* artifacts.getFileText('acme-agents', 'app', { ref: 'main', path: 'README.md' }).pipe(
    // A missing file or a missing `main` branch.
    Effect.catchIf((error) => error.isNotFound, () => Effect.succeed(''))
  );
});
```

## 5. Mind the rate limit on REST

On an API token, REST counts against the account limit (about 1,200 requests
per 5 minutes, see [Cloudflare API rate limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)). Walks such as
`compareBranches` and `lastChanges` cost a request per commit or tree they have
not cached. Run them on a binding or proxy where you can, keep `maxCommits` low
on REST, and reuse one client so its caches help.

## What's next

- [Proxy from a Worker](proxy-worker.md)
- [Artifacts API behaviour](../artifacts-api.md)

## Alchemy v2

The [Worker example](https://github.com/cloudflare/artifacts-sdk/blob/main/scenarios/compat/worker.ts)
uses `@alchemy.run/cloudflare` 2.0.0-beta.88. Declare
`Artifacts.Namespace` in the stack, acquire `Artifacts.ReadWriteNamespace`
with `Artifacts.ReadWriteNamespaceBinding`, and resolve `yield* client.raw`
inside the request. Keep the namespace from the marker alongside the
binding. Wrap it with `createBindingTransport` and set `refsFallback: 'none'`
to prevent token minting during reads.

The example shows both `makeArtifactsEffectClient` and a Layer for programs
that require `ArtifactsService`. Keep authorization in the Worker. Never
hand the raw binding to a browser or an agent. The SDK owns disposal of
the temporary repo handles it opens. Alchemy remains an application dependency.
