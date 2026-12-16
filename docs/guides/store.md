# Use the store without React

`@cloudflare/artifacts/store` holds the query cache the React hooks use,
with no React in it. Use it to write a Vue, Solid or Svelte adapter, to cache
reads in plain TypeScript, or to run the SDK's reads in a cache you already
have, such as TanStack Query.

It has two parts:

- **Definitions.** `createArtifactsQueries(client)` describes every read the
  hooks make: its key, how to fetch it, and the tags that mark it stale.
  `createArtifactsMutations(client)` describes every write and the tags it
  makes stale. Keys and fetchers live only here; the hooks use them too.
- **The store.** `createArtifactsStore()` runs the definitions: one read per
  key at a time, abort when no one needs it, a 5-minute GC for unused keys,
  invalidation by key prefix or tag, and per-session state.

## The session rule

What a read returns depends on who asks. When the signed-in user changes:

1. Empty the cache: `store.setSession(user.id)` with this store, or put the
   session in every key and empty the cache with your own.
2. Empty the client's commit, tree, blob and ref cache:
   `client.setSession(user.id)` empties it when the value differs from the
   last call's, so it is safe to call on every mount. Or make a new client.
3. Change the credential. `client.setSession` also calls the transport's
   `resetSession`: `createTokenTransport` forgets its token and calls
   `getToken` again, so `getToken` must return the new user's token, and a
   request from before the switch that gets a 401 fails instead of retrying
   with it. Your own bearer transport needs its own `resetSession`, or a new
   transport and client at each sign-in. A cookie session through
   `createProxyTransport` changes with the cookie.

The store also keeps a read or mutation started for the last user from writing
after the switch: its answer goes to whoever awaited it, not into the cache.
`ArtifactsProvider` does all three for you when `sessionKey` changes (step 3
through `resetSession`), and starts the agent context tray and selected lines
empty for the new user.

## 1. Read through the store

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';
import type { ArtifactRefs, CreateRepoResult } from '@cloudflare/artifacts';
import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';
import {
  createArtifactsMutations,
  createArtifactsQueries,
  createArtifactsStore,
} from '@cloudflare/artifacts/store';

const client = createArtifactsClient({ transport: createMockArtifactsTransport() });
const queries = createArtifactsQueries(client);
const mutations = createArtifactsMutations(client);
// With `client`, invalidating a repo's tag or refs key also drops the client's ref list for it.
const store = createArtifactsStore({ client });

const refs = queries.refs('acme-agents', 'agent-checkout-app');
const stop = store.subscribe(refs.key, () => {
  const { data, error, isFetching } = store.getSnapshot<ArtifactRefs>(refs.key);
  console.log(isFetching ? 'loading' : error?.message ?? data);
});
store.ensure(refs);

// A write invalidates the reads its tags name; subscribers see a new `version`.
const created = store.mutation<CreateRepoResult>();
await created.mutate(mutations.createRepo('acme-agents'), { name: 'new-repo' });

stop();
```

What each call does:

| Call | Does |
|---|---|
| `subscribe(key, listener)` | Calls `listener` when the key's snapshot changes. When the last subscriber leaves, the read in flight is aborted and the GC timer starts. A listener subscribed during a notify is called from the next one. |
| `getSnapshot(key)` | `{ data, error, isFetching, version }`. The same object until something changes, so `===` tells you whether to render again. |
| `ensure(query)` | Fetches when the key has no data or was invalidated, unless a read is in flight. Call it on mount and whenever `version` changes. |
| `loadMore(query)` | Appends the next page of a paged query (such as `queries.commits`). Keeps loaded data while fetching and on transient errors so calling it again retries the failed page; 401, 403 or 404 withdraws it. |
| `fetch(query, { force })` | Joins the read in flight or starts one; `force` replaces it (for a paged query, reloading every loaded page from the current tip). Resolves with the data, or rejects with an `ArtifactsError`. With no subscriber, the key is forgotten `gcTimeMs` after its read ends, never while it is in flight. |
| `invalidate(target?, options?)` | Calls the store's `client.forgetRefs(ns, repo)` for a repo tag or refs key in the target, runs each matching key's `onRefresh`, then marks the keys stale, aborts reads in flight, and bumps `version` so mounted views refetch while keeping their existing data (`isFetching: true`). Pass `{ drop: true }` to drop cached data at once (as `deleteRepo` does for the deleted repo). Target: key prefix (`['artifacts', 'refs', ns, repo]`), `{ tags }`, or a predicate on the key. No target: everything. |
| `setSession(key)` / `clear()` | Empties every key and resets every mutation; subscribers stay subscribed. |
| `mutation()` | One form's or button's mutation state: `subscribe`, `getSnapshot`, `mutate(definition, variables)`, `reset`. |
| `dispose()` | Aborts every read and GC timer. |

A 401, 403 or 404 drops the data a key had; other errors (network, 5xx) keep
it next to the `error`. Reads that stand or fall together carry the same
`sharesAccess` tag (a repo's commit history windows do): a 401, 403 or 404 on
one withdraws the others' data too, shows them the same error, and aborts their
reads in flight, without making them read again.

A mutation controller shows only its latest call: a new call empties the last
result at once, and an earlier call or one before `reset` never writes it. Use
one controller per `mutation.resource`, so a form moved to another repo does
not show the last repo's result, such as a token's plaintext. If a definition's
`invalidates` throws, the call still resolves (the write went through) and every
key is invalidated. `getSnapshot<T>` does not check `T`: pass the type the
definition returns.

Keys compare as JSON, except that object members in any order are the same
key, and `undefined`, `NaN`, `Infinity` and bigints don't turn into `null`.

## 2. Write an adapter

An adapter subscribes, reads the snapshot, and calls `ensure` when `version`
changes. Here is a Svelte store (it needs no Svelte import: `$repo` in a
component works with any object that has this `subscribe`):

```ts
import type { ArtifactsMutation, ArtifactsMutationSnapshot, ArtifactsQuery, ArtifactsQuerySnapshot, ArtifactsStore } from '@cloudflare/artifacts/store';

export function artifactsQuery<T>(store: ArtifactsStore, query: ArtifactsQuery<T>) {
  return {
    subscribe(run: (snapshot: ArtifactsQuerySnapshot<T>) => void): () => void {
      let version: number | undefined;
      const update = () => {
        const snapshot = store.getSnapshot<T>(query.key);
        // First run, or invalidated: read again. `ensure` skips keys that have data.
        if (snapshot.version !== version) {
          version = snapshot.version;
          store.ensure(query);
        }
        run(store.getSnapshot<T>(query.key));
      };
      // Subscribe first: the read belongs to a subscriber, so leaving aborts it.
      const unsubscribe = store.subscribe(query.key, update);
      update();
      return unsubscribe;
    },
    refetch: () => store.fetch(query, { force: true }).catch(() => {}),
  };
}

/** One per `definition.resource`: make a new one when the form moves to another repo. */
export function artifactsMutation<V, R>(store: ArtifactsStore, definition: ArtifactsMutation<V, R>) {
  const controller = store.mutation<R>();
  return {
    subscribe(run: (snapshot: ArtifactsMutationSnapshot<R>) => void): () => void {
      const unsubscribe = controller.subscribe(() => run(controller.getSnapshot()));
      run(controller.getSnapshot());
      return unsubscribe;
    },
    mutate: (variables: V) => controller.mutate(definition, variables),
    reset: controller.reset,
  };
}
```

Keep one store per app, and on a user switch call `store.setSession(user.id)`
and `client.setSession(user.id)`.

In Vue, do the same in a composable: a `shallowRef` set from `getSnapshot` in
the `subscribe` listener, `ensure` in a `watch` on `version`, and the
unsubscribe in `onScopeDispose`.

React's `/react` is this glue: `useSyncExternalStore(subscribe, getSnapshot)`
per hook, and `ensure` in an effect keyed on `version`. It makes a new store
when the client or `sessionKey` changes instead of calling `setSession`,
because `setSession` notifies subscribers and React forbids updates from
another component while it renders.

### Commit history

`queries.commits(ns, repo, params)` is an `ArtifactsPagedQuery`. Subscribe to
`commits.key` and call `store.ensure(commits)` for page 1,
`store.loadMore(commits)` for "load older", and `store.fetch(commits, { force:
true })` to reload every loaded page from the current tip. Each page reads from
the tip page 1 showed, so a push in between neither shifts nor repeats commits;
a transient error on `loadMore` keeps the loaded commits so calling `loadMore`
again retries the failed page, while a 401, 403 or 404 withdraws them and
resets to page 1.

## 3. Use the Effect API

`makeArtifactsStore()` is the same store, scoped: closing the scope aborts
every read and GC timer, and the reads and timers use the caller's services,
so a `TestClock` drives GC in tests. `fetchEffect` takes a definition or one
with an `effect` instead of `fetch`, such as a call on the Effect client.
`artifactsStoreChanges(store, key)` streams a key's snapshots and counts as a
subscriber (a function rather than a method, so apps that never stream don't
bundle `Stream`).

```ts
import { Effect, Stream } from 'effect';
import { ArtifactsService } from '@cloudflare/artifacts/effect';
import { artifactsQueryKeys, artifactsStoreChanges, artifactsTags, makeArtifactsStore } from '@cloudflare/artifacts/store';

const watchRefs = Effect.gen(function* () {
  const store = yield* makeArtifactsStore();
  const artifacts = yield* ArtifactsService;
  const refsQuery = {
    key: artifactsQueryKeys.refs('acme-agents', 'app'),
    effect: artifacts.listRefs('acme-agents', 'app'),
    invalidatedBy: [artifactsTags.repo('acme-agents', 'app')],
  };
  yield* artifactsStoreChanges<ArtifactRefs>(store, refsQuery.key).pipe(
    Stream.runForEach((snapshot) => Effect.log(snapshot.data?.defaultBranch)),
    Effect.forkScoped
  );
  return yield* store.fetchEffect(refsQuery);
}).pipe(Effect.scoped);
```

Interrupting `fetchEffect` leaves the shared read running for the store's
other callers.

## 4. Use your own cache

Every definition has `key`, `fetch(signal)`, `invalidatedBy` (tags),
`sharesAccess` (tags) and `sessionScoped: true`. Reads that resolve a branch
or `HEAD` also have `onRefresh`: call it before you invalidate or refetch
them, so they read the repo's ref list again instead of the one from up to
30 s ago. Every mutation has `resource`, `run(variables)` and
`invalidates(variables)`. On a 401, 403 or 404, remove the cached reads that
share one of the failing read's `sharesAccess` tags. With TanStack Query, this helper makes the session
a required part of every key:

```tsx
import { QueryClient, QueryClientProvider, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { artifactsTags, type ArtifactsTag } from '@cloudflare/artifacts/store';

/** The session comes first in the key, so one user's entries never answer another's reads. */
function artifactsQueryOptions<T>(sessionKey: string, query: ArtifactsQuery<T>) {
  return queryOptions({
    queryKey: [sessionKey, ...query.key],
    queryFn: ({ signal }) => query.fetch(signal),
    meta: { artifactsTags: query.invalidatedBy },
  });
}

function useArtifactsMutation<V, R>(mutation: ArtifactsMutation<V, R>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: mutation.run,
    onSuccess: (_result, variables) => {
      const stale = mutation.invalidates(variables);
      return queryClient.invalidateQueries({
        predicate: ({ meta }) => (meta?.artifactsTags as ReadonlyArray<ArtifactsTag> | undefined)?.some((tag) => stale.includes(tag)) ?? false,
      });
    },
  });
}

const queryClient = new QueryClient();

/** Sign-in, sign-out or a user switch: drop every user's entries and the client's objects. */
function onUserChange(user: { id: string } | null) {
  queryClient.clear();
  client.setSession(user?.id ?? null);
}

/** After a push: TanStack can't reach the client's 30 s cache of branch tips, so forget it first or `HEAD` reads stay on the old commit. */
function onPush(namespace: string, repo: string) {
  client.forgetRefs(namespace, repo);
  const tag = artifactsTags.repo(namespace, repo);
  return queryClient.invalidateQueries({
    predicate: ({ meta }) => (meta?.artifactsTags as ReadonlyArray<ArtifactsTag> | undefined)?.includes(tag) ?? false,
  });
}

function RepoList({ user }: { user: { id: string } }) {
  const repos = useQuery(artifactsQueryOptions(user.id, queries.repos('acme-agents')));
  const create = useArtifactsMutation(mutations.createRepo('acme-agents'));
  return (
    <>
      <ul>{repos.data?.items.map((repo) => <li key={repo.name}>{repo.name}</li>)}</ul>
      <button onClick={() => create.mutate({ name: 'new-repo' })}>New repo</button>
    </>
  );
}

export function TanStackApp({ user }: { user: { id: string } }) {
  return (
    <QueryClientProvider client={queryClient}>
      <RepoList user={user} />
    </QueryClientProvider>
  );
}
```

TanStack's `useMutation` keeps its result when its inputs change: render a
form per target with `key={mutation.resource}`, so a token minted for one repo
never shows in another's form.

With SWR, use `[sessionKey, ...query.key]` as the key and
`() => query.fetch(new AbortController().signal)` as the fetcher (SWR does not
abort), and `mutate` with a filter on the keys whose definitions carry the
tags.

## Bundle size

Measured with a Vite 7 production build (Effect 4.2, React left out), gzip:

| Bundle | Size |
|---|---|
| Proxy client only (`createArtifactsClient`) | 37.2 kB |
| `ArtifactsProvider` and `useArtifactsLoaders` | 43.7 kB |
| Client and every `/store` export | 43.5 kB |
| Client and every `/react` export | 46.9 kB |

Effect is about 16 kB of that weight (~45% of the proxy client), and the client
already loads it. An app that imports neither `/store` nor `/react` does not
bundle the store.
