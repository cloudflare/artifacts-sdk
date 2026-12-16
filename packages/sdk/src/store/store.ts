import { Cause, Duration, Effect, Exit, Queue, Stream } from 'effect';
import type { Context, Fiber, Scope } from 'effect';
import { toArtifactsError } from '../errors.js';
import type { ArtifactsError } from '../errors.js';
import { artifactsTags, repoOfTag } from './queries.js';
import type { ArtifactsMutation, ArtifactsPagedQuery, ArtifactsQuery, ArtifactsQueryKey, ArtifactsTag } from './queries.js';

/** What the store holds for one key. Replaced, never changed in place, so `===` says whether anything changed. */
export interface ArtifactsQuerySnapshot<T> {
  readonly data: T | undefined;
  readonly error: ArtifactsError | null;
  /** A read for this key is in flight. */
  readonly isFetching: boolean;
  /** Bumped when the key is invalidated: a mounted view should read it again (`ensure`). */
  readonly version: number;
}

export interface ArtifactsMutationSnapshot<TResult> {
  readonly data: TResult | undefined;
  readonly error: ArtifactsError | null;
  readonly isPending: boolean;
}

/** One caller's mutation state (a form, a button), kept per session by the store. */
export interface ArtifactsMutationController<TResult> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ArtifactsMutationSnapshot<TResult>;
  /**
   * Runs `mutation` and, on success, invalidates what it says (everything, if
   * `invalidates` throws: the write went through, so the call still
   * resolves). Resolves or rejects with an `ArtifactsError` whatever happens
   * next. The snapshot shows only the latest call: a new call empties it at
   * once, and an earlier call, a call before `reset`, or one before a session
   * change never writes it. After a session change a call invalidates
   * nothing. Use one controller per `mutation.resource`.
   */
  readonly mutate: <TVariables>(mutation: ArtifactsMutation<TVariables, TResult>, variables: TVariables) => Promise<TResult>;
  readonly reset: () => void;
}

/** A read the Effect API runs: like `ArtifactsQuery`, with an Effect instead of `fetch`. */
export interface ArtifactsEffectQuery<T> {
  readonly key: ArtifactsQueryKey;
  readonly effect: Effect.Effect<T, ArtifactsError>;
  readonly invalidatedBy: ReadonlyArray<ArtifactsTag>;
  readonly sharesAccess?: ReadonlyArray<ArtifactsTag>;
  readonly onRefresh?: () => void;
}

export type ArtifactsStoreQuery<T> = ArtifactsQuery<T> | ArtifactsEffectQuery<T>;

/** What `invalidate` drops: everything, keys starting with a prefix, keys with a tag, or keys a predicate picks. */
export type ArtifactsInvalidateTarget =
  | ArtifactsQueryKey
  | { readonly tags: ReadonlyArray<ArtifactsTag> }
  | ((key: ArtifactsQueryKey) => boolean);

export interface ArtifactsStoreOptions {
  /** How long a key no one subscribes to keeps its data, like TanStack Query's `gcTime`. Default 5 minutes. */
  gcTimeMs?: number;
  /** Who the data is for at the start; see `setSession`. */
  sessionKey?: string | number | null;
  /**
   * The client the queries read with. An invalidation of
   * `artifactsTags.repo(ns, repo)` or the repo's refs key calls its
   * `forgetRefs(ns, repo)`, mounted views or not, so a view opened right after
   * a refresh reads the new tips. `ArtifactsProvider` passes its client.
   */
  client?: { forgetRefs(namespace: string, repo: string): void };
}

export interface ArtifactsStore {
  /**
   * Calls `listener` when `key`'s snapshot changes. The last unsubscribe aborts
   * its read and starts the GC timer. A listener subscribed during a notify is
   * called from the next one.
   */
  subscribe(key: ArtifactsQueryKey, listener: () => void): () => void;
  /** The same object until something changes: safe for React's `useSyncExternalStore`. */
  getSnapshot<T>(key: ArtifactsQueryKey): ArtifactsQuerySnapshot<T>;
  /** Joins the read in flight for this key, or starts one. With `force`, the query's `onRefresh` runs and a new read replaces (aborts) it. */
  fetch<T>(query: ArtifactsStoreQuery<T>, options?: { force?: boolean }): Promise<T>;
  /** Fetches when the key has no data or was invalidated, unless a read is in flight. What a view calls on mount and on each new `version`. */
  ensure<T>(query: ArtifactsStoreQuery<T>): void;
  /**
   * Appends the next page of a paged query (such as `queries.commits`). Does
   * nothing without loaded data, without `hasMore`, or while a read is in
   * flight. A transient error keeps the loaded data so calling `loadMore`
   * again retries the failed page; a 401, 403 or 404 withdraws it.
   */
  loadMore<T>(query: ArtifactsPagedQuery<T>): Promise<T | undefined>;
  /**
   * Marks matching keys stale and aborts their reads in flight; subscribers
   * see a new `version` and refetch while keeping the existing data on screen.
   * Every matching key's `onRefresh` runs first, before any read restarts.
   * With `{ drop: true }`, cached data is dropped at once (used for repo
   * delete). No target: everything.
   */
  invalidate(target?: ArtifactsInvalidateTarget, options?: { drop?: boolean }): void;
  /** Who the data is for. */
  readonly sessionKey: string | number | null;
  /** A new value empties the store as `clear` does. The same value does nothing. */
  setSession(sessionKey: string | number | null): void;
  /**
   * Drops every key's data and error, aborts every read, and resets every
   * mutation. A read or mutation started before cannot write afterwards.
   * Subscribers stay subscribed.
   */
  clear(): void;
  /** A new mutation state, empty, tied to this store's session. */
  mutation<TResult>(): ArtifactsMutationController<TResult>;
  /**
   * Effect API: `fetch`, as an Effect. Interrupting it leaves the shared read
   * running for others; if the store aborts the read (invalidation, the last
   * subscriber leaving, a session switch), the Effect is interrupted.
   */
  fetchEffect<T>(query: ArtifactsStoreQuery<T>, options?: { force?: boolean }): Effect.Effect<T, ArtifactsError>;
  /**
   * Aborts every read and GC timer and forgets every key, subscribers
   * included, and no mutation in flight writes afterwards. For when the app
   * is done with the store.
   */
  dispose(): void;
}

/**
 * One read in flight. It exists before its fiber starts, so a `fetch` that
 * calls the store again while it starts (or settles at once) finds it: a
 * second fetch of the key joins it, an invalidation stops it.
 */
interface Read {
  fiber: Fiber.Fiber<unknown, ArtifactsError> | undefined;
  /** Stopped before its fiber existed: interrupted as soon as it does. */
  stopped: boolean;
  exit: Exit.Exit<unknown, ArtifactsError> | undefined;
  readonly observers: Set<(exit: Exit.Exit<unknown, ArtifactsError>) => void>;
  promise: Promise<unknown>;
}

/** Calls `observer` with the read's outcome, at once if it has one. Returns a function that stops it. */
function observe(read: Read, observer: (exit: Exit.Exit<unknown, ArtifactsError>) => void): () => void {
  if (read.exit) {
    observer(read.exit);
    return () => {};
  }
  read.observers.add(observer);
  return () => read.observers.delete(observer);
}

interface Entry {
  readonly key: ArtifactsQueryKey;
  data: unknown;
  error: ArtifactsError | null;
  version: number;
  /** Marked stale by `invalidate`: `ensure` refetches even while `data` is kept on screen. */
  stale: boolean;
  /** Pages loaded for a paged query (1 for non-paged or before any `loadMore`). */
  pages: number;
  tags: ReadonlyArray<ArtifactsTag>;
  /** `sharesAccess` of the last definition read for this key. */
  access: ReadonlyArray<ArtifactsTag>;
  /** `onRefresh` of the last definition read for this key. */
  onRefresh: (() => void) | undefined;
  /** The read in flight, or `undefined`. */
  reading: Read | undefined;
  gc: Fiber.Fiber<void> | undefined;
  readonly listeners: Set<() => void>;
  snapshot: ArtifactsQuerySnapshot<unknown>;
}

const IDLE: ArtifactsQuerySnapshot<never> = Object.freeze({ data: undefined, error: null, isFetching: false, version: 0 });
const IDLE_MUTATION: ArtifactsMutationSnapshot<never> = Object.freeze({ data: undefined, error: null, isPending: false });
const DEFAULT_GC_MS = 5 * 60 * 1000;

/**
 * A key's identity. Like `JSON.stringify`, but object members in any order
 * are the same key, and `undefined`, `NaN`, `Infinity` and bigints stay
 * apart from `null` (as JSON they all become `null`, or throw).
 */
function hashKey(key: ArtifactsQueryKey): string {
  // Built-in keys hold only strings, finite numbers, booleans and null: plain JSON, no replacer.
  if (key.every((part) => part === null || typeof part === 'string' || typeof part === 'boolean' || (typeof part === 'number' && Number.isFinite(part)))) {
    return JSON.stringify(key);
  }
  return JSON.stringify(key, (_name, value: unknown) => {
    if (value === undefined) {
      return { $undefined: true };
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { $number: String(value) };
    }
    if (typeof value === 'bigint') {
      return { $bigint: value.toString() };
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return value;
  });
}

/** Calls each listener subscribed when the notify began: one that subscribes again (or another) meanwhile waits for the next one. */
function notify(listeners: ReadonlySet<() => void>): void {
  if (listeners.size === 1) {
    // One listener (the usual case): no copy, and the loop ends before it could see a re-subscribe.
    for (const listener of listeners) {
      listener();
      return;
    }
  }
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function startsWith(key: ArtifactsQueryKey, prefix: ArtifactsQueryKey): boolean {
  return prefix.length <= key.length && prefix.every((part, index) => hashKey([part]) === hashKey([key[index]]));
}

function matcher(target: ArtifactsInvalidateTarget | undefined): (entry: Entry) => boolean {
  if (target === undefined) {
    return () => true;
  }
  if (typeof target === 'function') {
    return (entry) => target(entry.key);
  }
  if ('tags' in target) {
    const tags = new Set<string>(target.tags);
    return (entry) => entry.tags.some((tag) => tags.has(tag));
  }
  return (entry) => startsWith(entry.key, target);
}

function effectOf<T>(query: ArtifactsStoreQuery<T>): Effect.Effect<T, ArtifactsError> {
  if ('effect' in query) {
    return query.effect;
  }
  // Interrupting the fiber aborts `signal`.
  return Effect.tryPromise({ try: (signal) => query.fetch(signal), catch: toArtifactsError });
}

function isPaged<T>(query: ArtifactsStoreQuery<T>): query is ArtifactsPagedQuery<T> {
  return 'fetchReload' in query;
}

function aborted(): ArtifactsError {
  return toArtifactsError(new DOMException('The operation was aborted', 'AbortError'));
}

/** Fibers run with `context`: the default services, or the Effect caller's (a `TestClock` included). */
function makeStore(context: Context.Context<never> | undefined, options: ArtifactsStoreOptions = {}): ArtifactsStore {
  const gcTime = Duration.millis(options.gcTimeMs ?? DEFAULT_GC_MS);
  const fork = context ? Effect.runForkWith(context) : Effect.runFork;
  const entries = new Map<string, Entry>();
  const mutationListeners = new Set<() => void>();
  let sessionKey = options.sessionKey ?? null;
  // Bumped by `clear`. A read or mutation keeps the generation it started in
  // and writes only while it is current, so nothing started for the last
  // user lands after the next one's switch.
  let generation = 0;

  function publish(entry: Entry): void {
    entry.snapshot = { data: entry.data, error: entry.error, isFetching: entry.reading !== undefined, version: entry.version };
    notify(entry.listeners);
  }

  function entryFor(key: ArtifactsQueryKey): Entry {
    const hash = hashKey(key);
    let entry = entries.get(hash);
    if (!entry) {
      entry = { key, data: undefined, error: null, version: 0, stale: false, pages: 1, tags: [], access: [], onRefresh: undefined, reading: undefined, gc: undefined, listeners: new Set(), snapshot: IDLE };
      entries.set(hash, entry);
    }
    return entry;
  }

  /**
   * Forgets an entry once no one has subscribed for `gcTime`. A read still in
   * flight (a prefetch slower than `gcTime`) keeps it for another `gcTime`, so
   * its answer lands and a second fetch joins it instead of reading again.
   */
  function collectLater(entry: Entry): void {
    entry.gc?.interruptUnsafe();
    const hash = hashKey(entry.key);
    entry.gc = fork(
      Effect.sleep(gcTime).pipe(
        Effect.andThen(
          Effect.sync(() => {
            entry.gc = undefined;
            if (entry.listeners.size > 0 || entries.get(hash) !== entry) {
              return;
            }
            if (entry.reading) {
              collectLater(entry);
            } else {
              entries.delete(hash);
            }
          })
        )
      )
    );
  }

  /** Aborts the entry's read. Its fiber is interrupted, so it cannot write. */
  function stopRead(entry: Entry): void {
    const read = entry.reading;
    entry.reading = undefined;
    if (read?.fiber) {
      read.fiber.interruptUnsafe();
    } else if (read) {
      read.stopped = true;
    }
  }

  /**
   * A denial or a missing repo takes down the reads that share access with
   * the one that got it. Their `version` stays, so a mounted view shows the
   * error rather than reading again, and two windows cannot set each other off.
   */
  function withdraw(source: Entry, error: ArtifactsError): void {
    if (source.access.length === 0) {
      return;
    }
    const access = new Set<string>(source.access);
    for (const entry of entries.values()) {
      if (entry !== source && entry.access.some((tag) => access.has(tag))) {
        stopRead(entry);
        entry.data = undefined;
        entry.stale = false;
        entry.pages = 1;
        entry.error = error;
        publish(entry);
      }
    }
  }

  function start<T>(
    query: ArtifactsStoreQuery<T>,
    force: boolean,
    run?: Effect.Effect<T, ArtifactsError>,
    bumpPages = false
  ): Read {
    const entry = entryFor(query.key);
    if (!force && entry.reading) {
      // A read with no subscriber already has a GC timer, which waits for it to end.
      if (entry.listeners.size === 0 && !entry.gc) {
        collectLater(entry);
      }
      return entry.reading;
    }
    if (force) {
      query.onRefresh?.();
    }
    // No one subscribes: the key is forgotten `gcTime` after its latest read.
    if (entry.listeners.size === 0) {
      collectLater(entry);
    }
    // Only the latest read for a key may write it: a slower earlier one, or
    // one started before an invalidation, is interrupted and never lands.
    stopRead(entry);
    entry.tags = query.invalidatedBy;
    entry.access = query.sharesAccess ?? [];
    entry.onRefresh = query.onRefresh;
    const startedIn = generation;
    const hash = hashKey(query.key);
    const read: Read = { fiber: undefined, stopped: false, exit: undefined, observers: new Set(), promise: Promise.resolve() };
    const current = () => entry.reading === read && entries.get(hash) === entry && generation === startedIn;
    read.promise = new Promise<T>((resolve, reject) => {
      read.observers.add((exit) => {
        if (Exit.isSuccess(exit)) {
          if (current()) {
            entry.data = exit.value;
            entry.stale = false;
            if (bumpPages) {
              entry.pages++;
            }
            entry.error = null;
            entry.reading = undefined;
            publish(entry);
          }
          resolve(exit.value as T);
          return;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          // Interrupted by the store, which already let go of it, or by itself: then it stops fetching.
          if (current()) {
            entry.reading = undefined;
            publish(entry);
          }
          reject(aborted());
          return;
        }
        const error = toArtifactsError(Cause.squash(exit.cause));
        if (current()) {
          // A denial or a missing repo withdraws what an earlier read returned;
          // other errors (network, 5xx) keep it on screen.
          const withdrawn = error.isUnauthorized || error.isNotFound;
          if (withdrawn) {
            entry.data = undefined;
            entry.stale = false;
            entry.pages = 1;
          }
          entry.error = error;
          entry.reading = undefined;
          publish(entry);
          if (withdrawn) {
            withdraw(entry, error);
          }
        }
        reject(error);
      });
    });
    // Callers that drop the promise (`ensure`, `loadMore`) must not see unhandled rejections.
    read.promise.catch(() => {});
    entry.reading = read;
    const effect =
      run ??
      (isPaged(query) && entry.pages > 1
        ? Effect.tryPromise({ try: (signal) => query.fetchReload(entry.pages, signal), catch: toArtifactsError })
        : effectOf(query));
    const fiber = fork(effect);
    read.fiber = fiber;
    fiber.addObserver((exit) => {
      read.exit = exit;
      for (const observer of Array.from(read.observers)) {
        observer(exit);
      }
      read.observers.clear();
    });
    if (read.stopped) {
      fiber.interruptUnsafe();
    }
    if (entry.reading === read) {
      publish(entry);
    }
    return read;
  }

  function invalidateEntry(entry: Entry, drop: boolean): void {
    stopRead(entry);
    if (drop) {
      entry.data = undefined;
      entry.stale = false;
      entry.pages = 1;
    } else {
      entry.stale = true;
    }
    entry.version++;
    publish(entry);
  }

  /** `forgetRefs` once per repo whose `artifactsTags.repo` tag, or refs key, is in the target or `tags`. */
  function forgetRefsOf(target: ArtifactsInvalidateTarget | undefined, tags: ReadonlyArray<ArtifactsTag> = []): void {
    const client = options.client;
    if (!client) {
      return;
    }
    const all = target && typeof target === 'object' && 'tags' in target ? [...tags, ...target.tags] : [...tags];
    if (Array.isArray(target) && target[0] === 'artifacts' && target[1] === 'refs' && typeof target[2] === 'string' && typeof target[3] === 'string') {
      all.push(artifactsTags.repo(target[2], target[3]));
    }
    for (const tag of new Set(all)) {
      const repo = repoOfTag(tag);
      if (repo) {
        client.forgetRefs(...repo);
      }
    }
  }

  /** All `onRefresh` first: a listener may start a read as soon as its entry is invalidated. */
  function invalidateEntries(matched: ReadonlyArray<[Entry, boolean]>): void {
    for (const [entry] of matched) {
      entry.onRefresh?.();
    }
    for (const [entry, drop] of matched) {
      invalidateEntry(entry, drop);
    }
  }

  function invalidate(target?: ArtifactsInvalidateTarget, invalidateOptions?: { drop?: boolean }): void {
    const match = matcher(target);
    const drop = invalidateOptions?.drop ?? false;
    forgetRefsOf(target);
    const matched: Array<[Entry, boolean]> = [];
    for (const entry of entries.values()) {
      if (match(entry)) {
        matched.push([entry, drop]);
      }
    }
    invalidateEntries(matched);
  }

  function invalidateTags(tags: ReadonlyArray<ArtifactsTag>, dropTags: ReadonlyArray<ArtifactsTag>): void {
    const dropSet = new Set<string>(dropTags);
    const staleSet = new Set<string>(tags);
    forgetRefsOf(undefined, [...tags, ...dropTags]);
    const matched: Array<[Entry, boolean]> = [];
    for (const entry of entries.values()) {
      if (entry.tags.some((tag) => dropSet.has(tag))) {
        matched.push([entry, true]);
      } else if (entry.tags.some((tag) => staleSet.has(tag))) {
        matched.push([entry, false]);
      }
    }
    invalidateEntries(matched);
  }

  function clear(): void {
    generation++;
    for (const [hash, entry] of entries) {
      stopRead(entry);
      if (entry.listeners.size === 0) {
        entry.gc?.interruptUnsafe();
        entries.delete(hash);
        continue;
      }
      entry.data = undefined;
      entry.stale = false;
      entry.pages = 1;
      entry.error = null;
      entry.version++;
      publish(entry);
    }
    notify(mutationListeners);
  }

  function mutation<TResult>(): ArtifactsMutationController<TResult> {
    let state: ArtifactsMutationSnapshot<TResult> = IDLE_MUTATION;
    let stateGeneration = generation;
    // Bumped by each `mutate` and `reset`: only the latest call shows its
    // result, so a slow earlier call (another repo's token) cannot replace it.
    let latestCall = 0;
    const listeners = new Set<() => void>();
    const snapshot = () => (stateGeneration === generation ? state : IDLE_MUTATION);
    const set = (next: ArtifactsMutationSnapshot<TResult>) => {
      state = next;
      stateGeneration = generation;
      notify(listeners);
    };
    const onSessionChange = () => notify(listeners);
    return {
      subscribe(listener) {
        listeners.add(listener);
        mutationListeners.add(onSessionChange);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            mutationListeners.delete(onSessionChange);
          }
        };
      },
      getSnapshot: snapshot,
      async mutate(definition, variables) {
        const startedIn = generation;
        const call = ++latestCall;
        // The last call's result goes at once: it may be a plaintext token for another target.
        set({ data: undefined, error: null, isPending: true });
        let result: TResult;
        try {
          result = await definition.run(variables);
        } catch (error_: unknown) {
          const error = toArtifactsError(error_);
          if (generation === startedIn && call === latestCall) {
            set({ data: undefined, error, isPending: false });
          }
          throw error;
        }
        if (generation === startedIn) {
          if (call === latestCall) {
            set({ data: result, error: null, isPending: false });
          }
          // The write went through, so the caller gets its result even if `invalidates` throws;
          // then nothing says what went stale, so everything is.
          let tags: ReadonlyArray<ArtifactsTag> | undefined;
          let dropTags: ReadonlyArray<ArtifactsTag> | undefined;
          try {
            tags = definition.invalidates(variables);
            dropTags = definition.drops?.(variables);
          } catch {
            tags = undefined;
            dropTags = undefined;
          }
          if (!tags) {
            invalidate(undefined);
          } else if (dropTags?.length) {
            invalidateTags(tags, dropTags);
          } else {
            invalidate({ tags });
          }
        }
        return result;
      },
      reset() {
        latestCall++;
        set(IDLE_MUTATION);
      },
    };
  }

  function getSnapshot<T>(key: ArtifactsQueryKey): ArtifactsQuerySnapshot<T> {
    return (entries.get(hashKey(key))?.snapshot ?? IDLE) as ArtifactsQuerySnapshot<T>;
  }

  function subscribe(key: ArtifactsQueryKey, listener: () => void): () => void {
    const entry = entryFor(key);
    entry.gc?.interruptUnsafe();
    entry.gc = undefined;
    entry.listeners.add(listener);
    return () => {
      if (!entry.listeners.delete(listener) || entry.listeners.size > 0) {
        return;
      }
      // The last subscriber left (unmount or new key): stop its read; the next subscriber fetches again.
      if (entry.reading) {
        stopRead(entry);
        entry.snapshot = { ...entry.snapshot, isFetching: false };
      }
      if (entries.get(hashKey(key)) === entry) {
        collectLater(entry);
      }
    };
  }

  return {
    subscribe,
    getSnapshot,
    fetch<T>(query: ArtifactsStoreQuery<T>, fetchOptions?: { force?: boolean }) {
      return start(query, fetchOptions?.force ?? false).promise as Promise<T>;
    },
    ensure(query) {
      const entry = entries.get(hashKey(query.key));
      if (!entry?.reading && (entry?.data === undefined || entry.stale)) {
        start(query, false);
      }
    },
    loadMore<T>(query: ArtifactsPagedQuery<T>): Promise<T | undefined> {
      const entry = entries.get(hashKey(query.key));
      if (!entry || entry.reading || entry.data === undefined || !query.hasMore(entry.data as T)) {
        return Promise.resolve(undefined);
      }
      const previous = entry.data as T;
      const next = Effect.tryPromise({ try: (signal) => query.fetchNext(previous, signal), catch: toArtifactsError });
      return start(query, false, next, true).promise as Promise<T>;
    },
    invalidate,
    get sessionKey() {
      return sessionKey;
    },
    setSession(next) {
      if (next !== sessionKey) {
        sessionKey = next;
        clear();
      }
    },
    clear,
    mutation,
    fetchEffect<T>(query: ArtifactsStoreQuery<T>, fetchOptions?: { force?: boolean }) {
      return Effect.suspend(() => {
        const read = start(query, fetchOptions?.force ?? false);
        return Effect.callback<T, ArtifactsError>((resume) => {
          const stop = observe(read, (exit) => resume(exit as Exit.Exit<T, ArtifactsError>));
          return Effect.sync(stop);
        });
      });
    },
    dispose() {
      generation++;
      for (const entry of entries.values()) {
        stopRead(entry);
        entry.gc?.interruptUnsafe();
      }
      entries.clear();
    },
  };
}

/**
 * A query store for any framework: subscribe to a key, read its snapshot,
 * fetch with dedupe, invalidate by prefix or tag, and switch sessions.
 */
export function createArtifactsStore(options?: ArtifactsStoreOptions): ArtifactsStore {
  return makeStore(undefined, options);
}

/**
 * The store for Effect code: its reads and GC timers run with the caller's
 * services (a `TestClock` drives GC in tests), and closing the scope aborts
 * every read.
 */
export function makeArtifactsStore(options?: ArtifactsStoreOptions): Effect.Effect<ArtifactsStore, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.map(Effect.context<never>(), (context) => makeStore(context, options)),
    (store) => Effect.sync(() => store.dispose())
  );
}

/**
 * Effect API: `key`'s snapshots, the current one first. Pulling the stream
 * counts as a subscriber. A function, not a store method, so an app that
 * never streams does not bundle `Stream`.
 */
export function artifactsStoreChanges<T>(store: ArtifactsStore, key: ArtifactsQueryKey): Stream.Stream<ArtifactsQuerySnapshot<T>> {
  return Stream.callback<ArtifactsQuerySnapshot<T>>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const emit = () => Queue.offerUnsafe(queue, store.getSnapshot<T>(key));
        emit();
        return store.subscribe(key, emit);
      }),
      (unsubscribe) => Effect.sync(unsubscribe)
    )
  );
}
