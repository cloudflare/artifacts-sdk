# Read a repository at one commit

A push can change a branch between listing files and opening one.
Open a snapshot once for each view or job. Its `hash` identifies the
commit used by every read, including later pages of history.

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';

const client = createArtifactsClient({ baseUrl: '/api/artifacts' });
const repo = client.repo('acme-agents', 'app');
const view = await repo.snapshot('refs/heads/main');
const paths = await view.listFilePaths();
const readme = await view.getFile('README.md');
const page = await view.listCommits({ limit: 25 });
const citation = { hash: view.hash, path: readme.path };
```

Call `repo.snapshot('refs/heads/main')` again to refresh. Reopening reads
the branch again, even when you opt into caching with `engine.refCacheTtlMs`.
The first snapshot keeps its original hash. To reproduce a citation, pass
that hash to `repo.snapshot(hash)`.

For a raw URL from `HEAD` or a qualified name, use
`(await repo.snapshot(ref)).getRawFileUrl(path)`. The synchronous
`repo.rawUrl` can only resolve those names if you opted into ref caching
and the cached tip is still valid. You can always pass a full hash.

Omit the ref or pass `HEAD` to follow the default branch when opening.
A short name prefers a tag. Use `refs/heads/release` and `refs/tags/release`
to distinguish a branch and tag that share a name. An empty repository
has no snapshot and returns a 404. A missing ref in a populated repository
raises `ArtifactsRefNotFoundError`.

## Read limits and cancellation

- `listFilePaths(options)` accepts the usual tree limits, including
  `maxEntries` (50,000 by default).
- `getFile(path, options)` and `getRawFile(path, options)` accept `maxBytes`
  (4 MiB by default). Exceeding a limit returns 413.
- `getRawFileUrl(path)` returns a URL pinned to the hash, or `null` when
  the transport has no raw URL.
- `listCommits({ offset, limit })` starts the history at the snapshot hash.
  Advance the offset by the number of commits received.

Pass `{ signal }` as the second argument to `repo.snapshot`, in the
options for paths and files, or as the second argument to `listCommits`.
Each call has its own lifetime. A snapshot stores a commit ID. Reads can
still fail if the commit disappears or the viewer loses access.

## Effect

```ts
import { Effect } from 'effect';
import { ArtifactsReader } from '@cloudflare/artifacts/effect';

const inspect = Effect.gen(function* () {
  const reader = yield* ArtifactsReader;
  const view = yield* reader.snapshot('acme-agents', 'app', 'main');
  const file = yield* view.getFile('README.md', { maxBytes: 65536 });
  return { hash: view.hash, file };
});
```

Provide the [reader layer](read-only.md) after authorizing the caller.
Snapshot reads run in the caller's Effect context. A snapshot exposes
read methods only. The host still controls authorization and should set
its own limits when handing tools to an agent.
