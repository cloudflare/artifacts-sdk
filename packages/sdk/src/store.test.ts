import { Effect, Fiber, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import { createArtifactsClient } from './client.js';
import { createArtifactsError } from './errors.js';
import type { ArtifactsError } from './errors.js';
import { createMockArtifactsTransport } from './mock/index.js';
import {
  artifactsQueryKeys,
  artifactsStoreChanges,
  artifactsTags,
  createArtifactsMutations,
  createArtifactsQueries,
  createArtifactsStore,
  makeArtifactsStore,
} from './store/index.js';
import type { ArtifactsPagedQuery, ArtifactsQuery, ArtifactsTag } from './store/index.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from './transport.js';

const NS = 'acme-agents';
const REPO = 'agent-checkout-app';

/** A query whose reads wait until the test settles them, one by one. */
function held<T>(
  key: ReadonlyArray<unknown> = ['artifacts', 'repo', NS, REPO],
  invalidatedBy: ReadonlyArray<ArtifactsTag> = [artifactsTags.repo(NS, REPO)],
  sharesAccess: ReadonlyArray<ArtifactsTag> = []
) {
  const reads: Array<{ signal: AbortSignal; resolve: (value: T) => void; reject: (error: unknown) => void }> = [];
  const query: ArtifactsQuery<T> = {
    key,
    invalidatedBy,
    sharesAccess,
    sessionScoped: true,
    fetch: (signal) =>
      new Promise<T>((resolve, reject) => {
        reads.push({ signal, resolve, reject });
      }),
  };
  return { query, reads };
}

/** Which of `queries` (by name) carry one of `tags`, sorted. */
function namesHit(queries: Record<string, ArtifactsQuery<unknown>>, tags: ReadonlyArray<ArtifactsTag>): Array<string> {
  return Object.entries(queries)
    .filter(([, query]) => query.invalidatedBy.some((tag) => tags.includes(tag)))
    .map(([name]) => name)
    .sort();
}

/** An external cache's key: the session first, so one user's entries never answer another's reads. */
function keyOf(session: string, query: ArtifactsQuery<unknown>): string {
  return JSON.stringify([session, ...query.key]);
}

const flush = () => new Promise((resolve) => {
  setTimeout(resolve, 0);
});

function makeWireCommit(n: number) {
  return {
    hash: n.toString(16).padStart(40, '0'),
    treeHash: 'a'.repeat(40),
    parentHashes: [],
    authorName: 'a',
    authorEmail: 'a@example.com',
    authoredAt: 1_700_000_000,
    committerName: 'a',
    committerEmail: 'a@example.com',
    committedAt: 1_700_000_000,
    message: `c${n}`,
  };
}

describe('createArtifactsStore', () => {
  it('dedupes reads, keeps snapshots stable, and lets only the newest read write', async () => {
    const store = createArtifactsStore();
    const { query, reads } = held<string>();
    const idle = store.getSnapshot(query.key);
    expect(store.getSnapshot(query.key)).toBe(idle);

    const first = store.fetch(query);
    store.ensure(query);
    const joined = store.fetch(query);
    expect(reads).toHaveLength(1);
    const fetching = store.getSnapshot(query.key);
    expect(fetching).toMatchObject({ isFetching: true, data: undefined });
    expect(store.getSnapshot(query.key)).toBe(fetching);

    // `force` replaces the read: the first one is aborted and never lands.
    const forced = store.fetch(query, { force: true });
    expect(reads[0]?.signal.aborted).toBe(true);
    reads[0]?.resolve('stale');
    reads[1]?.resolve('fresh');
    await expect(forced).resolves.toBe('fresh');
    await expect(first).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    await expect(joined).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    const done = store.getSnapshot<string>(query.key);
    expect(done).toMatchObject({ data: 'fresh', error: null, isFetching: false });
    expect(store.getSnapshot(query.key)).toBe(done);

    // A 5xx keeps the data on screen; a 404 withdraws it.
    void store.fetch(query, { force: true }).catch(() => {});
    reads[2]?.reject(createArtifactsError('Service Unavailable', 503));
    await flush();
    expect(store.getSnapshot(query.key)).toMatchObject({ data: 'fresh', error: { status: 503 } });
    void store.fetch(query, { force: true }).catch(() => {});
    reads[3]?.reject(createArtifactsError('Not Found', 404));
    await flush();
    expect(store.getSnapshot(query.key)).toMatchObject({ data: undefined, error: { status: 404 } });
  });

  it('aborts a read when its last subscriber leaves, and forgets unused keys after gcTimeMs', async () => {
    vi.useFakeTimers();
    try {
      const store = createArtifactsStore({ gcTimeMs: 1000 });
      const { query, reads } = held<string>();
      const listener = vi.fn();
      const stopA = store.subscribe(query.key, listener);
      const stopB = store.subscribe(query.key, () => {});
      store.ensure(query);
      stopA();
      expect(reads[0]?.signal.aborted).toBe(false);
      stopB();
      expect(reads[0]?.signal.aborted).toBe(true);
      expect(store.getSnapshot(query.key).isFetching).toBe(false);

      const stop = store.subscribe(query.key, listener);
      store.ensure(query);
      reads[1]?.resolve('data');
      await vi.advanceTimersByTimeAsync(0);
      stop();
      // Back before the timer fires: the data is still there.
      vi.advanceTimersByTime(999);
      const again = store.subscribe(query.key, listener);
      vi.advanceTimersByTime(5000);
      expect(store.getSnapshot(query.key).data).toBe('data');
      again();
      vi.advanceTimersByTime(1000);
      expect(store.getSnapshot(query.key).data).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates by prefix, tag or predicate: keeps data stale while refetching, aborts reads in flight, and drops data with { drop: true }', async () => {
    const store = createArtifactsStore();
    const repo = held<string>(['artifacts', 'repo', NS, REPO]);
    const tokens = held<string>(['artifacts', 'tokens', NS, REPO, 'active', 1, 30], [artifactsTags.tokens(NS, REPO)]);
    // Element by element: `5` is not a prefix of `50`.
    const limit5 = held<string>(['artifacts', 'commits', NS, REPO, '', 5], []);
    const limit50 = held<string>(['artifacts', 'commits', NS, REPO, '', 50], []);
    for (const { query } of [repo, tokens, limit5, limit50]) {
      store.subscribe(query.key, () => {});
      store.ensure(query);
    }
    repo.reads[0]?.resolve('repo');
    limit5.reads[0]?.resolve('5');
    limit50.reads[0]?.resolve('50');
    await flush();

    store.invalidate({ tags: [artifactsTags.tokens(NS, REPO)] });
    expect(tokens.reads[0]?.signal.aborted).toBe(true);
    tokens.reads[0]?.resolve('late');
    await flush();
    expect(store.getSnapshot(tokens.query.key)).toMatchObject({ data: undefined, version: 1 });
    expect(store.getSnapshot(repo.query.key)).toMatchObject({ data: 'repo', version: 0 });

    // Prefix invalidation keeps data on screen, bumps version, and makes ensure refetch with isFetching true.
    store.invalidate(['artifacts', 'commits', NS, REPO, '', 5]);
    expect(store.getSnapshot(limit5.query.key)).toMatchObject({ data: '5', version: 1, isFetching: false });
    expect(store.getSnapshot(limit50.query.key)).toMatchObject({ data: '50', version: 0 });
    store.ensure(limit5.query);
    expect(store.getSnapshot(limit5.query.key)).toMatchObject({ data: '5', isFetching: true });
    limit5.reads[1]?.resolve('5-fresh');
    await flush();
    expect(store.getSnapshot(limit5.query.key)).toMatchObject({ data: '5-fresh', isFetching: false });

    // `{ drop: true }` drops data at once.
    store.invalidate((key) => key[1] === 'repo', { drop: true });
    expect(store.getSnapshot(repo.query.key)).toMatchObject({ data: undefined, version: 1 });
    store.invalidate();
    expect(store.getSnapshot(limit50.query.key)).toMatchObject({ data: '50', version: 1 });
    store.ensure(limit50.query);
    expect(limit50.reads).toHaveLength(2);
  });

  it('a session switch drops reads and mutations in flight: nothing from the last user lands', async () => {
    const store = createArtifactsStore({ sessionKey: 'alice' });
    const { query, reads } = held<string>();
    const listener = vi.fn();
    store.subscribe(query.key, listener);
    store.ensure(query);
    reads[0]?.resolve('alice repo');
    await flush();
    // Alice reads again, then mints a token; both are still in flight when Bob signs in.
    void store.fetch(query, { force: true }).catch(() => {});
    const unsubscribed = held<string>(['artifacts', 'tree', NS, REPO, 'a'.repeat(40)]);
    const prefetch = store.fetch(unsubscribed.query);
    const token = store.mutation<string>();
    const mutationListener = vi.fn();
    token.subscribe(mutationListener);
    const pending = held<string>();
    const invalidates = vi.fn(() => [artifactsTags.repo(NS, REPO)]);
    const minted = token.mutate({ resource: 'mint', run: () => pending.query.fetch(new AbortController().signal), invalidates }, undefined);
    expect(token.getSnapshot().isPending).toBe(true);

    store.setSession('bob');
    expect(store.sessionKey).toBe('bob');
    expect(reads[1]?.signal.aborted).toBe(true);
    expect(unsubscribed.reads[0]?.signal.aborted).toBe(true);
    expect(store.getSnapshot(query.key)).toMatchObject({ data: undefined, error: null, isFetching: false });
    expect(token.getSnapshot()).toMatchObject({ data: undefined, isPending: false });
    expect(mutationListener).toHaveBeenCalled();

    // Alice's late answers arrive: the caller still gets them, the store keeps none.
    reads[1]?.resolve('alice again');
    unsubscribed.reads[0]?.resolve('alice tree');
    pending.reads[0]?.resolve('alice plaintext');
    await expect(minted).resolves.toBe('alice plaintext');
    await expect(prefetch).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    expect(store.getSnapshot(query.key).data).toBeUndefined();
    expect(store.getSnapshot(unsubscribed.query.key).data).toBeUndefined();
    expect(token.getSnapshot().data).toBeUndefined();
    expect(invalidates).not.toHaveBeenCalled();
    // Bob's own read writes as usual. The same session key again changes nothing.
    store.ensure(query);
    reads[2]?.resolve('bob repo');
    await flush();
    store.setSession('bob');
    expect(store.getSnapshot(query.key).data).toBe('bob repo');
  });

  it('a mutation shows only its latest call: a new call empties the last result; an overtaken or reset call never lands', async () => {
    const store = createArtifactsStore();
    const mint = store.mutation<string>();
    const answers: Array<(value: string) => void> = [];
    const invalidates = vi.fn(() => [artifactsTags.tokens(NS, REPO)]);
    const definition = { resource: 'mint', run: () =>
        new Promise<string>((resolve) => {
          answers.push(resolve);
        }),
      invalidates,
    };
    const first = mint.mutate(definition, undefined);
    answers[0]?.('first plaintext');
    await first;
    expect(mint.getSnapshot().data).toBe('first plaintext');
    const second = mint.mutate(definition, undefined);
    expect(mint.getSnapshot()).toEqual({ data: undefined, error: null, isPending: true });
    const third = mint.mutate(definition, undefined);
    answers[2]?.('third plaintext');
    await third;
    answers[1]?.('second plaintext');
    await expect(second).resolves.toBe('second plaintext');
    expect(mint.getSnapshot()).toEqual({ data: 'third plaintext', error: null, isPending: false });
    // Every call changed the server, so each one's reads are stale.
    expect(invalidates).toHaveBeenCalledTimes(3);
    const fourth = mint.mutate(definition, undefined);
    mint.reset();
    answers[3]?.('fourth plaintext');
    await fourth;
    expect(mint.getSnapshot()).toEqual({ data: undefined, error: null, isPending: false });
  });

  it("a denied history window withdraws the repo's other windows and their reads in flight, without a refetch loop", async () => {
    const store = createArtifactsStore();
    const history = [artifactsTags.history(NS, REPO)];
    const page1 = held<string>(['artifacts', 'commits', NS, REPO, '', 2, null], [], history);
    const page2 = held<string>(['artifacts', 'commits', NS, REPO, '', 2, null, 2], [], history);
    const dev = held<string>(['artifacts', 'commits', NS, REPO, 'dev', null, null], [], history);
    const otherRepo = held<string>(['artifacts', 'commits', NS, 'other-repo', '', null, null], [], [artifactsTags.history(NS, 'other-repo')]);
    for (const { query } of [page1, page2, dev, otherRepo]) {
      store.subscribe(query.key, () => {});
      store.ensure(query);
    }
    page1.reads[0]?.resolve('page 1');
    dev.reads[0]?.resolve('dev');
    otherRepo.reads[0]?.resolve('other');
    await flush();

    void store.fetch(page1.query, { force: true }).catch(() => {});
    page1.reads[1]?.reject(createArtifactsError('Forbidden', 403));
    await flush();
    expect(page2.reads[0]?.signal.aborted).toBe(true);
    page2.reads[0]?.resolve('late page 2');
    await flush();
    for (const { query } of [page1, page2, dev]) {
      expect(store.getSnapshot(query.key)).toMatchObject({ data: undefined, error: { status: 403 }, isFetching: false, version: 0 });
    }
    expect(store.getSnapshot(otherRepo.query.key).data).toBe('other');
    // The version stays, so a mounted view does not read (and get denied) again on its own; a new mount does.
    store.ensure(dev.query);
    expect(dev.reads).toHaveLength(2);
  });

  it('loadMore appends from page 1 tip (push-safe), keeps commits on 5xx and retries, and force fetch reloads all loaded pages', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const log = `/namespaces/${NS}/repos/${REPO}/log`;
    const history = (await mock.request<Array<{ hash: string }>>({ method: 'GET', path: log, query: { limit: 100 } })).data;
    let pushed = false;
    let failNext = false;
    const logQueries: Array<unknown> = [];
    const transport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        if (req.path === log) {
          logQueries.push(req.query);
          if (failNext) {
            failNext = false;
            throw createArtifactsError('Service Unavailable', 503);
          }
          if (pushed && req.query?.ref === undefined) {
            const offset = Number(req.query?.offset ?? 0);
            return { data: [{ ...history[0], hash: 'e'.repeat(40) }, ...history].slice(offset, offset + Number(req.query?.limit)) } as never;
          }
        }
        return mock.request<T>(req);
      },
    };
    const client = createArtifactsClient({ transport, engine: { maxRetries: 0 } });
    const commits = createArtifactsQueries(client).commits(NS, REPO, { limit: 1 });
    const store = createArtifactsStore();
    store.subscribe(commits.key, () => {});

    await store.fetch(commits);
    expect(store.getSnapshot(commits.key).data).toMatchObject({ items: [{ hash: history[0]?.hash }], hasMore: true });

    // A push lands before page 2, and the first loadMore fails with 503:
    // loaded commits stay on screen with the error, and loadMore tries page 2 again.
    pushed = true;
    failNext = true;
    await expect(store.loadMore(commits)).rejects.toMatchObject({ status: 503 });
    expect(store.getSnapshot(commits.key)).toMatchObject({
      data: { items: [{ hash: history[0]?.hash }], hasMore: true },
      error: { status: 503 },
      isFetching: false,
    });

    await store.loadMore(commits);
    expect(store.getSnapshot(commits.key).data).toMatchObject({
      items: [{ hash: history[0]?.hash }, { hash: history[1]?.hash }],
      hasMore: true,
    });
    expect(store.getSnapshot(commits.key).error).toBeNull();

    // A forced fetch reloads all 2 loaded pages from the current tip in one request.
    logQueries.length = 0;
    await store.fetch(commits, { force: true });
    expect(logQueries).toEqual([expect.objectContaining({ offset: 0, limit: 3 })]);
    expect(store.getSnapshot(commits.key).data).toMatchObject({
      items: [{ hash: 'e'.repeat(40) }, { hash: history[0]?.hash }],
    });
  });

  it('a >999-row commit reload pins later chunks to the first chunk tip so a push mid-reload does not duplicate or drop rows', async () => {
    const initial = Array.from({ length: 1300 }, (_, i) => makeWireCommit(1300 - i));
    const pushedCommit = makeWireCommit(9999);
    let pushed = false;
    const queriesSent: Array<{ ref: unknown; offset: unknown; limit: unknown }> = [];
    const transport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        queriesSent.push({ ref: req.query?.ref, offset: req.query?.offset, limit: req.query?.limit });
        const offset = Number(req.query?.offset ?? 0);
        const limit = Number(req.query?.limit ?? 50);
        // A branch read sees the push once it lands; a pinned hash read walks from that hash.
        const list = req.query?.ref === initial[0]?.hash ? initial : pushed ? [pushedCommit, ...initial] : initial;
        if (queriesSent.length === 1) {
          pushed = true;
        }
        return { data: list.slice(offset, offset + limit) } as never;
      },
    };
    const client = createArtifactsClient({ transport, engine: { maxRetries: 0 } });
    const commits = createArtifactsQueries(client).commits(NS, REPO, { limit: 600 });
    const reloaded = await commits.fetchReload(2, new AbortController().signal);
    expect(queriesSent).toEqual([
      { ref: undefined, offset: 0, limit: 1000 },
      { ref: initial[0]?.hash, offset: 999, limit: 202 },
    ]);
    expect(reloaded.items).toHaveLength(1200);
    expect(new Set(reloaded.items.map((c) => c.hash)).size).toBe(1200);
    expect(reloaded.items[0]?.hash).toBe(initial[0]?.hash);
    expect(reloaded.items[999]?.hash).toBe(initial[999]?.hash);
  });

  it('a loadMore that lands after a force reload or invalidate is dropped and does not bump page depth', async () => {
    const store = createArtifactsStore();
    const reloads: Array<number> = [];
    const nextResolvers: Array<(value: { items: Array<string>; hasMore: boolean }) => void> = [];
    const reloadResolvers: Array<(value: { items: Array<string>; hasMore: boolean }) => void> = [];
    const paged: ArtifactsPagedQuery<{ items: Array<string>; hasMore: boolean }> = {
      key: ['artifacts', 'commits', NS, REPO, '', 1, null],
      invalidatedBy: [artifactsTags.repo(NS, REPO)],
      sharesAccess: [artifactsTags.history(NS, REPO)],
      sessionScoped: true,
      fetch: () => Promise.resolve({ items: ['c1'], hasMore: true }),
      // Deliberately ignores `signal` to simulate a late settlement after abort.
      fetchNext: () =>
        new Promise((resolve) => {
          nextResolvers.push(resolve);
        }),
      fetchReload: (pages) => {
        reloads.push(pages);
        return new Promise((resolve) => {
          reloadResolvers.push(resolve);
        });
      },
      hasMore: (data) => data.hasMore,
    };
    store.subscribe(paged.key, () => {});
    await store.fetch(paged);

    // 1. Force reload overtakes an in-flight loadMore.
    const staleMore = store.loadMore(paged);
    const forced = store.fetch(paged, { force: true });
    nextResolvers[0]?.({ items: ['c1', 'c2-stale'], hasMore: true });
    await expect(staleMore).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    await forced;
    expect(store.getSnapshot(paged.key).data).toEqual({ items: ['c1'], hasMore: true });
    // Page depth stayed 1 (forced reload ran `fetch`, not `fetchReload(2)`).
    expect(reloads).toEqual([]);

    // 2. Invalidate overtakes an in-flight loadMore: page 1 stays on screen while refetching, and the late page 2 never lands.
    const invalidatedMore = store.loadMore(paged);
    store.invalidate(paged.key);
    nextResolvers[1]?.({ items: ['c1', 'c2-late'], hasMore: true });
    await expect(invalidatedMore).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    expect(store.getSnapshot(paged.key)).toMatchObject({ data: { items: ['c1'], hasMore: true }, version: 1, isFetching: false });
    await store.fetch(paged);
    expect(reloads).toEqual([]);
  });

  it('a 403 on loadMore withdraws sibling history windows and resets depth; setSession resets depth and drops in-flight loadMore', async () => {
    const store = createArtifactsStore({ sessionKey: 'alice' });
    const reloads: Array<number> = [];
    let failNextWith: ArtifactsError | null = null;
    let holdNext: ((value: { items: Array<string>; hasMore: boolean }) => void) | undefined;
    const makePaged = (ref: string): ArtifactsPagedQuery<{ items: Array<string>; hasMore: boolean }> => ({
      key: ['artifacts', 'commits', NS, REPO, ref, 1, null],
      invalidatedBy: [artifactsTags.repo(NS, REPO)],
      sharesAccess: [artifactsTags.history(NS, REPO)],
      sessionScoped: true,
      fetch: () => Promise.resolve({ items: [`${ref}-1`], hasMore: true }),
      fetchNext: () => {
        if (failNextWith) {
          const err = failNextWith;
          failNextWith = null;
          return Promise.reject(err);
        }
        return new Promise((resolve) => {
          holdNext = resolve;
        });
      },
      fetchReload: (pages) => {
        reloads.push(pages);
        return Promise.resolve({ items: [`${ref}-reloaded`], hasMore: true });
      },
      hasMore: (data) => data.hasMore,
    });
    const main = makePaged('main');
    const dev = makePaged('dev');
    store.subscribe(main.key, () => {});
    store.subscribe(dev.key, () => {});
    await Promise.all([store.fetch(main), store.fetch(dev)]);

    // Load page 2 on main, then fail page 3 with 403 -> withdraws both and resets main's depth to 1.
    const page2 = store.loadMore(main);
    holdNext?.({ items: ['main-1', 'main-2'], hasMore: true });
    await page2;
    failNextWith = createArtifactsError('Forbidden', 403);
    await expect(store.loadMore(main)).rejects.toMatchObject({ status: 403 });
    expect(store.getSnapshot(main.key)).toMatchObject({ data: undefined, error: { status: 403 } });
    expect(store.getSnapshot(dev.key)).toMatchObject({ data: undefined, error: { status: 403 } });
    // Refetching main now reads page 1 (not fetchReload(2)).
    await store.fetch(main, { force: true });
    expect(reloads).toEqual([]);

    // Load page 2, start page 3, then switch session -> drops in-flight read and resets depth to 1.
    const again = store.loadMore(main);
    holdNext?.({ items: ['main-1', 'main-2'], hasMore: true });
    await again;
    const inFlight = store.loadMore(main);
    store.setSession('bob');
    holdNext?.({ items: ['main-1', 'main-2', 'main-3'], hasMore: true });
    await expect(inFlight).rejects.toMatchObject({ cause: { name: 'AbortError' } });
    expect(store.getSnapshot(main.key)).toMatchObject({ data: undefined, error: null, isFetching: false });
    await store.fetch(main);
    expect(reloads).toEqual([]);
  });

  it('a prefetch slower than gcTimeMs keeps its key: its answer lands, and a second fetch joins it', async () => {
    vi.useFakeTimers();
    try {
      const store = createArtifactsStore({ gcTimeMs: 1000 });
      const { query, reads } = held<string>();
      void store.fetch(query);
      vi.advanceTimersByTime(1500);
      void store.fetch(query);
      expect(reads).toHaveLength(1);
      reads[0]?.resolve('late');
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot(query.key).data).toBe('late');
      // Then, unused, it goes.
      vi.advanceTimersByTime(1000);
      expect(store.getSnapshot(query.key).data).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fetch that joins a prefetch does not keep the key forever', async () => {
    vi.useFakeTimers();
    try {
      const store = createArtifactsStore({ gcTimeMs: 1000 });
      const { query, reads } = held<string>();
      void store.fetch(query);
      void store.fetch(query);
      reads[0]?.resolve('data');
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(1000);
      expect(store.getSnapshot(query.key).data).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a listener that subscribes again during a notify is called once per change', () => {
    const store = createArtifactsStore();
    const { query } = held<string>();
    let calls = 0;
    let stop: (() => void) | undefined;
    // Unsubscribe and subscribe again on every call, as some adapters do; the cap only stops a runaway loop.
    const listener = () => {
      calls++;
      if (calls < 10) {
        stop?.();
        stop = store.subscribe(query.key, listener);
      }
    };
    stop = store.subscribe(query.key, listener);
    store.invalidate(query.key);
    expect(calls).toBe(1);
  });

  it('a fetch that fetches its own key as it starts joins its read', async () => {
    const store = createArtifactsStore();
    const signals: Array<AbortSignal> = [];
    let inner: Promise<string> | undefined;
    const query: ArtifactsQuery<string> = {
      key: ['artifacts', 'repo', NS, REPO],
      invalidatedBy: [],
      sessionScoped: true,
      fetch: (signal) => {
        signals.push(signal);
        inner ??= store.fetch(query);
        return new Promise(() => {});
      },
    };
    const outer = store.fetch(query);
    expect(signals).toHaveLength(1);
    expect(inner).toBe(outer);
  });

  it('keys with object members in another order, or undefined, NaN or a bigint, are their own keys', async () => {
    const store = createArtifactsStore();
    const a = held<string>(['artifacts', 'x', { a: 1, b: 2 }]);
    void store.fetch(a.query);
    a.reads[0]?.resolve('ab');
    await flush();
    expect(store.getSnapshot(['artifacts', 'x', { b: 2, a: 1 }]).data).toBe('ab');
    store.invalidate(['artifacts', 'x', { b: 2, a: 1 }], { drop: true });
    expect(store.getSnapshot(a.query.key).data).toBeUndefined();

    const missing = held<string>(['artifacts', 'y', undefined]);
    const nan = held<string>(['artifacts', 'y', Number.NaN]);
    void store.fetch(missing.query);
    missing.reads[0]?.resolve('undefined');
    void store.fetch(nan.query).catch(() => {});
    nan.reads[0]?.reject(createArtifactsError('bad limit', 400));
    await flush();
    expect(store.getSnapshot(['artifacts', 'y', null])).toMatchObject({ data: undefined, error: null });
    expect(store.getSnapshot(missing.query.key).data).toBe('undefined');
    expect(() => store.getSnapshot(['artifacts', 1n])).not.toThrow();
  });

  it('a write that went through resolves, and invalidates everything, even if its invalidates throws', async () => {
    const store = createArtifactsStore();
    const mutation = store.mutation<string>();
    const { query, reads } = held<string>();
    void store.fetch(query);
    reads[0]?.resolve('data');
    await flush();
    const throwing = {
      resource: '["test"]',
      run: () => Promise.resolve('written'),
      invalidates: (): Array<ArtifactsTag> => {
        throw new Error('bug in invalidates');
      },
    };
    await expect(mutation.mutate(throwing, undefined)).resolves.toBe('written');
    expect(mutation.getSnapshot()).toMatchObject({ data: 'written', error: null });
    // Nothing says what went stale, so everything is marked stale for refetch.
    expect(store.getSnapshot(query.key)).toMatchObject({ data: 'data', version: 1 });
    store.ensure(query);
    expect(reads).toHaveLength(2);
  });

  it('deleteRepo drops the deleted repo data at once while keeping the repo list on screen during refetch', async () => {
    const store = createArtifactsStore();
    const list = held<string>(['artifacts', 'repos', NS], [artifactsTags.repos(NS)]);
    const repo = held<string>(['artifacts', 'repo', NS, REPO], [artifactsTags.repo(NS, REPO)]);
    for (const { query } of [list, repo]) {
      store.subscribe(query.key, () => {});
      store.ensure(query);
    }
    list.reads[0]?.resolve('list-before');
    repo.reads[0]?.resolve('repo-data');
    await flush();

    const remove = store.mutation<void>();
    await remove.mutate(
      {
        resource: '["deleteRepo"]',
        run: () => Promise.resolve(),
        invalidates: () => [artifactsTags.repos(NS), artifactsTags.repo(NS, REPO)],
        drops: () => [artifactsTags.repo(NS, REPO)],
      },
      undefined
    );
    expect(store.getSnapshot(list.query.key)).toMatchObject({ data: 'list-before', version: 1 });
    expect(store.getSnapshot(repo.query.key)).toMatchObject({ data: undefined, version: 1 });
  });

  it('Effect API: reads and GC run on the caller\'s services, and closing the scope aborts reads', async () => {
    const { query, reads } = held<string>();
    const tree = held<string>(['artifacts', 'tree', NS, REPO, 'b'.repeat(40)]);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* makeArtifactsStore({ gcTimeMs: 60_000 });
          const changes = yield* Stream.runCollect(Stream.take(artifactsStoreChanges<string>(store, query.key), 3)).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const read = yield* store.fetchEffect(query).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          reads[0]?.resolve('data');
          expect(yield* Fiber.join(read)).toBe('data');
          const snapshots = yield* Fiber.join(changes);
          // The stream was the only subscriber: the TestClock, not the wall clock, collects the key.
          yield* TestClock.adjust(59_999);
          expect(store.getSnapshot(query.key).data).toBe('data');
          yield* TestClock.adjust(1);
          expect(store.getSnapshot(query.key).data).toBeUndefined();
          void store.fetch(tree.query).catch(() => {});
          return snapshots.map((snapshot) => [snapshot.isFetching, snapshot.data]);
        })
      ).pipe(Effect.provide(TestClock.layer()))
    );
    expect(seen).toEqual([[false, undefined], [true, undefined], [false, 'data']]);
    expect(tree.reads[0]?.signal.aborted).toBe(true);
  });
});

describe('query and mutation definitions', () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const queries = createArtifactsQueries(client);
  const mutations = createArtifactsMutations(client);
  const sha = 'c'.repeat(40);

  /** One definition of every kind, for NS/REPO, plus one of another repo and namespace. */
  const all = {
    namespaces: queries.namespaces(),
    namespace: queries.namespace(NS),
    repos: queries.repos(NS),
    otherRepos: queries.repos('other-ns'),
    reposAcross: queries.reposAcross('all'),
    repo: queries.repo(NS, REPO),
    otherRepo: queries.repo(NS, 'other-repo'),
    // The name a create, fork, import or template makes in the expectations below.
    newRepo: queries.repo(NS, 'r'),
    refs: queries.refs(NS, REPO),
    commits: queries.commits(NS, REPO),
    commit: queries.commit(NS, REPO, sha),
    tree: queries.tree(NS, REPO, sha),
    treeByRef: queries.tree(NS, REPO, { ref: 'main', path: 'src' }),
    fileTree: queries.fileTree(NS, REPO, sha),
    filePaths: queries.filePaths(NS, REPO, { ref: 'main' }),
    file: queries.file(NS, REPO, { ref: 'main', path: 'README.md' }),
    commitDiff: queries.commitDiff(NS, REPO, sha),
    compareCommits: queries.compareCommits(NS, REPO, sha, sha),
    compareBranches: queries.compareBranches(NS, REPO, 'main', 'dev'),
    lastChanges: queries.lastChanges(NS, REPO, sha, ''),
    tokens: queries.tokens(NS, REPO),
  };

  it('the same input gives the same key, and every kind has its own', () => {
    expect(queries.reposAcross(['b', 'a', 'b'], { limit: 5 }).key).toEqual(queries.reposAcross(['a', 'b'], { limit: 5 }).key);
    expect(queries.tree(NS, REPO, { ref: '', path: '/' }).key).toEqual(queries.tree(NS, REPO, { ref: 'HEAD', path: '.' }).key);
    expect(queries.filePaths(NS, REPO, { ref: '' }).key).toEqual(queries.filePaths(NS, REPO, { ref: 'HEAD', path: '' }).key);
    expect(queries.fileTree(NS, REPO, sha, { maxDepth: 3 }).key).toEqual(createArtifactsQueries(client).fileTree(NS, REPO, sha, { maxDepth: 3 }).key);
    expect(queries.commitDiff(NS, REPO, sha, { maxFiles: 1 }).key).not.toEqual(all.commitDiff.key);
    const keys = Object.values(all).map((query) => JSON.stringify(query.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.values(all).every((query) => query.sessionScoped && query.key[0] === 'artifacts')).toBe(true);
    // History windows stand or fall together; nothing else shares access.
    const history = [artifactsTags.history(NS, REPO)];
    expect(all.commits.sharesAccess).toEqual(history);
    expect(Object.entries(all).filter(([, query]) => query.sharesAccess?.length).map(([name]) => name)).toEqual(['commits']);
  });

  it('each mutation makes stale exactly the reads it changes', () => {
    // `namespace` shows a repo count, so every repo create or delete in it refetches it.
    const lists = ['namespace', 'namespaces', 'reposAcross', 'repos'];
    const inRepo = ['repo', 'refs', 'commits', 'commit', 'tree', 'treeByRef', 'fileTree', 'filePaths', 'file', 'commitDiff', 'compareCommits', 'compareBranches', 'lastChanges', 'tokens'];
    // A new repo's name also refetches a view that answered 404 for it.
    const made = [...lists, 'newRepo'].sort();
    expect(namesHit(all, mutations.createNamespace().invalidates({ namespace: 'n' }))).toEqual(['namespace', 'namespaces', 'reposAcross']);
    expect(namesHit(all, mutations.deleteNamespace().invalidates(NS))).toEqual(['namespace', 'namespaces', 'reposAcross']);
    expect(namesHit(all, mutations.createRepo(NS).invalidates({ name: 'r' }))).toEqual(made);
    expect(namesHit(all, mutations.createFromTemplate(NS).invalidates({ repo: 'r', template: { url: 'https://github.com/a/b' } }))).toEqual(made);
    expect(namesHit(all, mutations.forkRepo(NS, REPO).invalidates({ name: 'r' }))).toEqual(made);
    expect(namesHit(all, mutations.importRepo(NS).invalidates({ repo: 'r', url: 'https://github.com/a/b' }))).toEqual(made);
    expect(namesHit(all, mutations.deleteRepo(NS).invalidates(REPO))).toEqual([...lists, ...inRepo].sort());
    expect(namesHit(all, mutations.createToken(NS, REPO).invalidates({ scope: 'read' }))).toEqual(['tokens']);
    expect(namesHit(all, mutations.revokeToken(NS, REPO).invalidates('tok'))).toEqual(['tokens']);
  });

  it('a definition runs in another cache: session in the key, tags for invalidation', async () => {
    // The smallest external cache: what an adapter for TanStack Query or SWR does.
    const cache = new Map<string, { data: unknown; tags: ReadonlyArray<ArtifactsTag> }>();
    async function read<T>(session: string, query: ArtifactsQuery<T>): Promise<T> {
      const hit = cache.get(keyOf(session, query));
      if (hit) {
        return hit.data as T;
      }
      const data = await query.fetch(new AbortController().signal);
      cache.set(keyOf(session, query), { data, tags: query.invalidatedBy });
      return data;
    }
    const before = await read('alice', queries.repos(NS));
    expect(before.items.map((r) => r.name)).toContain(REPO);
    expect(cache.has(keyOf('bob', queries.repos(NS)))).toBe(false);

    const remove = mutations.deleteRepo(NS);
    await remove.run(REPO);
    const stale = new Set(remove.invalidates(REPO));
    for (const [key, entry] of cache) {
      if (entry.tags.some((tag) => stale.has(tag))) {
        cache.delete(key);
      }
    }
    const after = await read('alice', queries.repos(NS));
    expect(after.items.map((r) => r.name)).not.toContain(REPO);
  });

  it('queries.commits and queries.file refuse unknown option keys with 400 (including warm multi-page reload)', async () => {
    const signal = new AbortController().signal;
    await expect(queries.commits(NS, REPO, { cursor: 'abc' } as never).fetch(signal)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('unknown option `cursor`'),
    });
    const fresh = createArtifactsQueries(createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) }));
    const store = createArtifactsStore();
    const valid = fresh.commits(NS, REPO, { limit: 1 });
    store.subscribe(valid.key, () => {});
    await store.fetch(valid);
    await store.loadMore(valid);
    await expect(store.fetch(fresh.commits(NS, REPO, { limit: 1, cursor: 'abc' } as never), { force: true })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('unknown option `cursor`'),
    });
    await expect(queries.file(NS, REPO, { ref: 'main', path: 'README.md', max_bytes: 10 } as never).fetch(signal)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('`max_bytes` is now `maxBytes`'),
    });
  });

  it('one repo refresh after a push: every branch and HEAD view lands on the new tip from one ref read, with a same-named tag', async () => {
    const repoWith = (...files: Array<string>) =>
      createMockArtifactsTransport({
        latencyMs: 0,
        includeDefaultData: false,
        repos: {
          [NS]: {
            [REPO]: {
              commits: files.map((contents, i) => ({ message: `v${i + 1}`, files: { 'README.md': contents, 'b.md': contents } })),
              // A tag `main` on the first commit: git reads the short name `main` there.
              tags: { main: 0 },
            },
          },
        },
      });
    let current = repoWith('one');
    let refReads = 0;
    const liveClient = createArtifactsClient({
      transport: {
        request: (req) => {
          refReads += req.path.endsWith('/refs') ? 1 : 0;
          return current.request(req);
        },
      },
    });
    const liveQueries = createArtifactsQueries(liveClient);
    const liveStore = createArtifactsStore({ gcTimeMs: 60_000 });
    const refsQ = liveQueries.refs(NS, REPO);
    const logQ = liveQueries.commits(NS, REPO, { ref: 'refs/heads/main' });
    const files = [
      liveQueries.file(NS, REPO, { ref: 'refs/heads/main', path: 'README.md' }),
      liveQueries.file(NS, REPO, { ref: 'HEAD', path: 'README.md' }),
      liveQueries.file(NS, REPO, { ref: 'HEAD', path: 'b.md' }),
    ];
    const views: Array<ArtifactsQuery<unknown>> = [refsQ, logQ, ...files];
    for (const view of views) {
      // A listener that refetches at once, as soon as its key is invalidated.
      liveStore.subscribe(view.key, () => {
        liveStore.ensure(view);
      });
    }
    await Promise.all(views.map((view) => liveStore.fetch(view)));
    const snap = <T>(q: ArtifactsQuery<T>) => liveStore.getSnapshot<T>(q.key);
    expect(files.map((q) => snap(q).data?.file.contents)).toEqual(['one', 'one', 'one']);

    current = repoWith('one', 'two');
    refReads = 0;
    liveStore.invalidate({ tags: [artifactsTags.repo(NS, REPO)] });
    await vi.waitFor(() => {
      expect(views.some((view) => liveStore.getSnapshot(view.key).isFetching)).toBe(false);
    });
    const tip = snap(refsQ).data?.branches.find((b) => b.name === 'main')?.hash;
    expect(snap(logQ).data?.items[0]?.hash).toBe(tip);
    expect(files.map((q) => snap(q).data?.file.contents)).toEqual(['two', 'two', 'two']);
    expect(refReads).toBe(1);
    liveStore.dispose();
  });

  it('a repo refresh with no view of the repo mounted still drops the client ref list: a view opened next reads the new tip', async () => {
    const repoWith = (...files: Array<string>) =>
      createMockArtifactsTransport({
        latencyMs: 0,
        includeDefaultData: false,
        repos: { [NS]: { [REPO]: { commits: files.map((contents, i) => ({ message: `v${i + 1}`, files: { 'README.md': contents } })) } } },
      });
    let current = repoWith('one');
    const liveClient = createArtifactsClient({ transport: { request: (req) => current.request(req) } });
    const liveStore = createArtifactsStore({ client: liveClient });
    const open = () => liveStore.fetch(createArtifactsQueries(liveClient).file(NS, REPO, { ref: 'refs/heads/main', path: 'README.md' }));
    expect(await liveClient.getFileText(NS, REPO, { ref: 'refs/heads/main', path: 'README.md' })).toBe('one');

    current = repoWith('one', 'two');
    liveStore.invalidate({ tags: [artifactsTags.repo(NS, REPO)] });
    expect((await open()).file.contents).toBe('two');

    current = repoWith('one', 'two', 'three');
    liveStore.invalidate(artifactsQueryKeys.refs(NS, REPO));
    expect(await liveClient.getFileText(NS, REPO, { ref: 'refs/heads/main', path: 'README.md' })).toBe('three');

    // { ref, path } tree and filePaths queries also refresh against the new tip on repo invalidation.
    const liveQueries = createArtifactsQueries(liveClient);
    expect(await liveStore.fetch(liveQueries.filePaths(NS, REPO, { ref: 'HEAD' }))).toEqual(['README.md']);
    current = createMockArtifactsTransport({
      latencyMs: 0,
      includeDefaultData: false,
      repos: { [NS]: { [REPO]: { commits: [{ message: 'v4', files: { 'README.md': 'four', 'src/new.ts': 'export {}' } }] } } },
    });
    liveStore.invalidate({ tags: [artifactsTags.repo(NS, REPO)] });
    expect((await liveStore.fetch(liveQueries.tree(NS, REPO, { ref: 'HEAD', path: '' }))).map((e) => e.name)).toContain('src');
    expect(await liveStore.fetch(liveQueries.filePaths(NS, REPO, { ref: 'HEAD' }))).toEqual(['src/new.ts', 'README.md']);
    liveStore.dispose();
  });
});
