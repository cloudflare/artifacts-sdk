# Use with the Kumo Artifacts block

Connect the Kumo Artifacts block to your Worker in about ten lines, with
read-only loaders and a per-user session boundary. For a whole app that does
this behind Cloudflare Access, start from the
[`artifacts-starter`](https://github.com/cloudflare/artifacts-sdk/tree/main/templates/artifacts-starter)
template.

## 1. Serve the read-only proxy from your Worker

Mount `handleArtifacts` behind your app's own access check. Without
`authorize`, anyone who can reach the route can read every repo in these
bindings.

```ts
import { handleArtifacts } from '@cloudflare/artifacts/server';

export default {
  fetch(request: Request, env: Env) {
    return handleArtifacts(request, {
      bindings: { acme: env.ARTIFACTS },
      basePath: '/api/artifacts',
    });
  },
};
```

`handleArtifacts` answers GET and HEAD reads only (writes and token routes
answer 405) and keeps caches per binding, so calling it per request is cheap.
Pass `authorize` and `filterRepos` when your app checks access inside the
route, or switch to `createArtifactsHandler` when you also need writes; see
[Proxy from a Worker](proxy-worker.md).

## 2. Mount the provider and spread the loaders

```tsx
import { ArtifactsProvider, useArtifactsLoaders } from '@cloudflare/artifacts/react';
import { Artifacts } from './components/kumo/artifacts/artifacts';

function Repos() {
  return <Artifacts {...useArtifactsLoaders()} />;
}

export function App({ user }: { user: { id: string } }) {
  return (
    <ArtifactsProvider baseUrl="/api/artifacts" namespace="acme" sessionKey={user.id}>
      <Repos />
    </ArtifactsProvider>
  );
}
```

- **Provider required**: every hook, including `useArtifactsLoaders()`, must
  render inside `<ArtifactsProvider>`. `baseUrl` defaults to `/api/artifacts`,
  so you can leave it out when mounted at that path.
- **Namespace rule**: a call uses the namespace you pass to it, else the
  provider's `namespace`. If neither is set (`namespace=""` counts as unset),
  the call rejects with a 400 error rather than falling back to a default
  binding.
- **Partial results**. If some namespaces fail, `repos` and `searchRepos`
  return `partial: true` with the available rows. Hide totals and empty
  messages and retry without a cursor. All namespaces failing rejects the
  call. Update copied Kumo blocks to render the retry notice.
- **File list in one request**: `paths` asks the Worker for the whole list
  in one request, after the path loader resolves the ref. `handleArtifacts`
  lists the tree next to the binding, 1,000 entries a read, and keeps each
  tree's list, so the next viewer of that tree gets it at once. Past 64 folder
  levels, 5,000 reads or 200,000 entries it answers 413, never part of a list.
- **Fresh reads**: each loader call reads again, `refs/heads/…` and
  `refs/tags/…` included, so the block's Refresh and Retry buttons work, while
  immutable Git objects (commits, trees, blobs) still come from the client's
  cache.
- **Session switch**. Use a non-secret `sessionKey` that changes with the
  viewer, account or permissions. Changing it remounts all children and
  clears previous rows, selections, pending effects and cached objects.
  Put persistent UI outside the provider. For older SDKs also set React's
  `key` to the same scope. With standalone loaders, key the block itself.

## 3. What the loaders read

Each loader takes one object with `namespace` and `repo`, and
`{ signal }` to cancel:

- `repos`, `searchRepos`: a page of repos across namespaces
- `repo`, `refs`: one repo, and its branches, tags and real default branch
- `tree`, `file`, `paths`: one folder, one file, every file path at a ref
- `commits`, `commit`: a page of history, and one commit with the paths it
  changed (no file contents). Like the binding's `log`, `commits` returns an
  empty page for an unknown ref or an offset past the end. Missing repos
  and permission errors still reject.
- `commitDiff`: one commit against its first parent, with each file's old
  and new text, a unified `patch`, and `additions` / `deletions`
- `compare`: `base` against `head`. By default (`mode: 'branch'`) from the
  merge base, with the commits only on `head`, as a pull request shows it;
  `mode: 'commit'` diffs the two revisions directly.

`ref`, `base` and `head` take a branch, a tag, a commit hash, or `''` for the
default branch.

```ts
import type { ArtifactsLoaders } from '@cloudflare/artifacts';

async function pullRequest(loaders: ArtifactsLoaders, head: string, signal: AbortSignal) {
  const pr = await loaders.compare({ namespace: '', repo: 'agent-checkout-app', base: '', head }, { signal });
  return {
    commits: pr.commits?.length ?? 0,
    files: pr.files.map((file) => ({ path: file.path, kind: file.kind, patch: file.patch })),
    more: pr.truncated ? pr.omittedFiles : 0,
  };
}
```

See [Build a diff view](diff-view.md#6-from-the-loaders) for the limits and
how to render the files.

## 4. Outside React

Use `createArtifactsLoaders` directly with a client (`createArtifactsClient()`
with no arguments points at `/api/artifacts`):

```ts
import { createArtifactsClient, createArtifactsLoaders } from '@cloudflare/artifacts';

const loaders = createArtifactsLoaders(createArtifactsClient(), { namespace: 'acme' });
```

Pass `paths: { maxEntries, maxTreeReads, maxDepth }` to set lower limits for
the `paths` loader, `maxBytes` for `file`, and `diff` (the
[diff limits](diff-view.md#5-set-the-limits), with `maxCommits`) for
`commitDiff` and `compare`.

Without a `namespace` option, `createArtifactsLoaders(client)` falls back to
the proxy's default namespace (`_default`), which `handleArtifacts(request, { binding: env.ARTIFACTS })`
serves. Its `authorize` and `filterRepos` see `route.namespace` `'_default'`,
or the binding's name when the same binding is also in `bindings`.

## 5. Errors

Every loader rejects with an `ArtifactsError` (or an `AbortError` when
cancelled). `error.code` stays the numeric Artifacts API code; error kinds are
in `error.name` (and `instanceof`):

- `ArtifactsNotFoundError` (404): missing repo, file, or commit
- `ArtifactsRefNotFoundError` (404, subclass of `ArtifactsNotFoundError`): unknown branch, tag, or commit in a non-empty repo
- `ArtifactsIsDirectoryError` (404, subclass of `ArtifactsNotFoundError`): a `file` read on a folder path
- `ArtifactsUnauthorizedError` (401 / 403), `ArtifactsConflictError` (409), `ArtifactsRateLimitError` (429)
- `ArtifactsError` with status 413: a `file` over 4 MiB (pass `maxBytes` to `createArtifactsLoaders` to read more), or a `commitDiff` or `compare` past `maxTreeReads` or `maxChangedPaths`
- `ArtifactsError` with status 422: a branch `compare` of revisions with no shared commit, or whose merge base is past `maxCommits`
