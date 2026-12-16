# Quickstart: a repo view in under a minute

Show a repo's latest commits and a file in React, on mock data, with no
account and no backend. Then swap the mock for your Worker.

## Before you begin

- A React 18 or 19 app (Vite, Next.js, anything).
- Node 20 or later. React 18 or 19 for the hooks.

## 1. Install

```sh
pnpm add @cloudflare/artifacts
```

## 2. Render commits and a file on the mock

The mock transport answers every Artifacts route from memory, with two seeded
repos in the `acme-agents` namespace.

```tsx
import { createArtifactsClient } from '@cloudflare/artifacts';
import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';
import { ArtifactsProvider, useCommits, useFile, useRefs } from '@cloudflare/artifacts/react';

// Create the client once, outside components.
const client = createArtifactsClient({ transport: createMockArtifactsTransport() });

function Repo() {
  const refs = useRefs({ repo: 'agent-checkout-app' });
  const log = useCommits({ repo: 'agent-checkout-app', limit: 10 });
  const head = log.data?.items[0];
  const readme = useFile({
    repo: 'agent-checkout-app',
    ref: head?.hash,
    path: 'README.md',
    maxBytes: 4 * 1024 * 1024,
    enabled: Boolean(head),
  });

  if (log.isLoading) return <p>Loading…</p>;
  if (log.error && !log.data) return <p>{log.error.message}</p>;
  return (
    <>
      <h2>{refs.data?.defaultBranch}</h2>
      {log.error && <p>{log.error.message}</p>}
      <ul>
        {log.data?.items.map((c) => <li key={c.hash}>{c.message.split('\n')[0]}</li>)}
      </ul>
      {log.data?.hasMore && (
        <button disabled={log.isFetching} onClick={log.loadOlder}>Load older</button>
      )}
      <pre>{readme.data?.file.contents}</pre>
    </>
  );
}

export function App() {
  return (
    <ArtifactsProvider client={client} namespace="acme-agents">
      <Repo />
    </ArtifactsProvider>
  );
}
```

Each hook (including `useArtifactsLoaders()`) requires `<ArtifactsProvider>`
and takes one object. `namespace` comes from the object, else from
`<ArtifactsProvider namespace>`; here every hook reads `acme-agents`. Pass
`namespace` in the object to read another one. Browser hooks never fall back
to a default binding.

### When a hook fetches

A hook fetches when `enabled` is true or left out. Pass `enabled: false` to
wait, as `useFile` waits for `head` above. A missing required field while
enabled is an error, not a wait: `readme.error` is a 400 that names the field
(such as `` `ref` is required ``), and nothing is read. No namespace in the
object or on the provider is the same error. Mutation hooks such as
`useCreateRepo()` never run on their own; without a namespace, `mutate`
rejects with that 400.

Pin file reads to a commit hash (`head.hash`), not a branch name: the hash
never changes, so the result is safe to cache. A repo's files can be up to
32 MiB; `useFile` defaults `maxBytes` to 4 MiB (`4 * 1024 * 1024`) so a bigger
file is a 413 error instead of being read whole. Pass a bigger `maxBytes` (such
as `32 * 1024 * 1024`) to opt out. The Promise and Effect reads (`getFile`,
`getFileText`, `getRawFile`, `getBlob` and `getBlobBytes`) stay uncapped unless
you pass `maxBytes`.

### Open a folder or list file paths

Pass `ref` and `path` to `useTree` to read any folder directly (`ref` left out, `''` or `'HEAD'` for the default branch; `path` left out or `''` for the root), or pass a 40-character tree hash as `hash` (such as `entry.hash` from a parent folder):

```tsx
import { useFilePaths, useTree } from '@cloudflare/artifacts/react';

function Folder({ namespace, repo, branch, path = '' }: { namespace: string; repo: string; branch?: string; path?: string }) {
  const entries = useTree({ namespace, repo, ref: branch, path });
  const paths = useFilePaths({ namespace, repo, ref: branch });
  return (
    <>
      <ul>{entries.data?.map((entry) => <li key={entry.hash}>{entry.name}</li>)}</ul>
      <p>{paths.data?.length ?? 0} files</p>
    </>
  );
}
```

Without React, call `repo.tree({ ref, path })` / `client.getTree(ns, repo, { ref, path })` and `repo.filePaths({ ref })` / `client.listFilePaths(ns, repo, { ref })`. `useFilePaths` and `useFileTree` also take `ref` and `path`, or a tree `hash`, capped by `FileTreeOptions` (`maxDepth` default 64, `maxEntries` 50,000, `maxTreeReads` 1,000): `listFilePaths` fails with 413 past any of them (never returning an incomplete list), while `getFileTree` leaves deeper folders unexpanded and fails with 413 past `maxEntries` or `maxTreeReads`.

## 3. Swap the mock for your Worker

A browser cannot call Artifacts directly (no CORS, and tokens must stay on the
server). Serve the SDK's handler from your Worker, then point the client at it
(`createArtifactsClient()` defaults to `{ baseUrl: '/api/artifacts' }`, or
pass `baseUrl` directly to `<ArtifactsProvider baseUrl="/api/artifacts" namespace="acme-agents">`):

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';

const client = createArtifactsClient({ baseUrl: '/api/artifacts' });
```

The hooks and their data stay the same. Set up the Worker with
[Proxy from a Worker](guides/proxy-worker.md).

When the signed-in user changes, tell the provider, so the next user never
sees the last one's cached data: pass `sessionKey={user.id}`. That empties the
hooks' cache, the agent context tray, and the client's commit, tree and blob
cache, even for a shared `client` and across a remount (sign-out, then
sign-in). A transport that holds a token forgets it too: `createTokenTransport`
calls `getToken` again, so `getToken` must return the signed-in user's token,
and your own bearer transport can do the same in `resetSession`. A new
`client`, or a `config` with new header values or `engine`
options, also starts over. `fetch` and a `headers` function can be inline:
requests call the latest one, so a new function neither refetches nor tells
the provider the user changed. A shared `client` serves one user at a time:
for two users on one screen, give each provider its own client or `config`.
Mutation results (such as a new token's plaintext) belong to
the session that made them and disappear with it. Deleting a repo drops everything read from it at once, diffs and trees included,
since a new repo can reuse the name. A refetch that answers 401, 403 or 404
drops the data it had too; other refetches (after a mutation, invalidation, or
param change on the same query) keep showing the previous data with
`isFetching` true until the new answer arrives. On a param change (such as
advancing a cursor or switching branches), `isPreviousData` is also `true` so a
pager can disable its Next button (`disabled={repos.isPreviousData}`) instead of
re-submitting the previous page's cursor. A refetch (or `loadOlder`) that
fails another way (network or 5xx) keeps `data` and sets `error`: render both
instead of hiding `data` behind `if (error)`.

After a change the hooks can't see, such as a `git push`, call the function
from `useInvalidateArtifacts()` with `{ tags: [artifactsTags.repo(namespace, repo)] }`
to refresh every view of that repo at once (refs, commits, files, diffs), or
pass a key prefix such as `artifactsQueryKeys.refs(namespace, repo)` for one
view.

## What's next

- [Proxy from a Worker with `authorize`](guides/proxy-worker.md)
- [Use with the Kumo Artifacts block](guides/kumo-block.md)
- [Build a diff view](guides/diff-view.md)
- [Use the Effect client](guides/effect-client.md)
- [How to call the Artifacts API](artifacts-api.md): refs, paging, errors, binding vs REST
