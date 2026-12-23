# Use the Effect client

Every Promise method is an Effect v4 program underneath. Use the Effect client
for retries, interruption, typed errors and composition in servers and jobs.

For a viewer or job, use [separate reader, writer and token services](read-only.md#effect-services)
to declare which operations the program needs. The example below provides
the full client.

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

Choose a maximum for the job and pin subsequent pages to the first commit.
A push between pages then leaves the offsets stable. Advance by the number of
commits received. This example returns at most 1,000 commits.

```ts
import type { ArtifactCommit, PaginatedResult } from '@cloudflare/artifacts';

const history = Effect.gen(function* () {
  const artifacts = yield* ArtifactsService;
  const commits: ArtifactCommit[] = [];
  const snapshot = yield* artifacts.snapshot('acme-agents', 'app');
  while (commits.length < 1000) {
    const page: PaginatedResult<ArtifactCommit> = yield* snapshot.listCommits({
      limit: Math.min(100, 1000 - commits.length), offset: commits.length,
    });
    if (!page.items.length) break;
    commits.push(...page.items);
    if (!page.hasMore) break;
  }
  return commits;
});
```

Use the [same snapshot](snapshots.md) for paths and bytes, and cite
`snapshot.hash`. Opening a snapshot requires a commit. Use `listCommits`
directly if an empty repository should return an empty page.

Leave out `ref` (or pass `HEAD`) for the default branch. The SDK reads
`refs/heads/…`, `refs/tags/…` and `HEAD` (for file reads) at the commit hash
the repo's ref list advertises, so a same-named tag never stands in for a
branch. Unqualified names go to Artifacts unchanged, even if they match
a cached commit prefix. Use a full hash for a commit.

Mutable refs resolve fresh by default. To reuse advertised tips for up to
30 seconds, pass `{ refCacheTtlMs: 30_000 }` as the second argument to
`makeArtifactsEffectClient` or set `engine: { refCacheTtlMs: 30_000 }` on
`createArtifactsClient`. Call `forgetRefs(namespace, repo)` after a push
when caching is enabled. Opening a snapshot always resolves the ref fresh.

Like the binding's `log`, `listCommits` returns an empty page for an
unresolved ref or an offset past the end. Opening a snapshot requires
a commit, so an unknown ref in a populated repo still raises
`ArtifactsRefNotFoundError`. Repository and permission errors propagate.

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
(`maxRetries`). The engine never retries a mutation. For proxied
`listFilePaths`, only the server retries each upstream read. A browser
`maxRetries: 0` leaves the server's budget unchanged. The default is at
most three attempts for a transient failure of one read. Busy import polls
have their own deadline and count. A transient failure resets neither.

Recursive pages run in the same Effect as the lookup, including interruption,
the provided clock and random service. With a caller span, the SDK records
retry and poll counts, page number and the path source (`listing`, `cache`
or `walk`). These attributes exclude names, URLs, paths and credentials.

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
