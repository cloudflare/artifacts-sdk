'use client';

import { createContext, createElement, useCallback, useContext, useEffect, useInsertionEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { createArtifactsClient } from '../client.js';
import {
  COMPARE_BRANCHES_KEYS,
  DIFF_KEYS,
  FILE_TREE_KEYS,
  GET_FILE_KEYS,
  LAST_CHANGES_KEYS,
  LIST_COMMITS_KEYS,
  LIST_NAMESPACES_KEYS,
  LIST_REPOS_ACROSS_KEYS,
  LIST_REPOS_KEYS,
  LIST_TOKENS_KEYS,
  TREE_REF_KEYS,
  unknownOptionError,
} from '../options.js';
import { createArtifactsError, overMaxBytes } from '../errors.js';
import { createArtifactsLoaders } from '../loaders.js';
import type { ArtifactsLoader, ArtifactsLoaders } from '../loaders.js';
import type { ArtifactsError } from '../errors.js';
import type { ArtifactsClient, ArtifactsClientConfig } from '../client.js';
import type { ArtifactsEngineOptions } from '../effect/index.js';
import { extractCodeSelection, formatAgentContext } from '../diff.js';
import { artifactsQueryKeys, artifactsTags, createArtifactsMutations, createArtifactsQueries, createArtifactsStore } from '../store/index.js';
import type {
  ArtifactsInvalidateTarget,
  ArtifactsMutation,
  ArtifactsMutations,
  ArtifactsQueries,
  ArtifactsQuery,
  ArtifactsStore,
  ArtifactsTag,
  CreateFromTemplateVariables,
} from '../store/index.js';
import type {
  ArtifactBranchCompare,
  ArtifactCodeSelection,
  ArtifactCommit,
  ArtifactCommitDiff,
  ArtifactCompareDiff,
  ArtifactFileResult,
  ArtifactLastChanges,
  ArtifactNamespace,
  ArtifactRefs,
  ArtifactRepo,
  ArtifactToken,
  ArtifactTreeEntry,
  ArtifactTreeNode,
  CompareBranchesOptions,
  CreateNamespaceParams,
  CreateFromTemplateResult,
  CreateRepoParams,
  CreateRepoResult,
  CreateTokenParams,
  CreateTokenResult,
  DeleteResult,
  DiffOptions,
  FileTreeOptions,
  ForkRepoParams,
  ForkRepoResult,
  ImportRepoParams,
  LastChangesOptions,
  ListCommitsParams,
  ListNamespacesParams,
  ListReposAcrossParams,
  ListReposParams,
  ListTokensParams,
  NamespaceScope,
  PaginatedResult,
  ReposAcrossPage,
  TreeTarget,
} from '../types.js';

/** What every repo or namespace hook's argument has: `namespace` (else the provider's) and `enabled`. */
interface HookScope {
  /** Defaults to `<ArtifactsProvider namespace>`. With neither, the hook returns a 400 `error`. */
  namespace?: string | undefined;
  /** Fetch only while true. Defaults to true. */
  enabled?: boolean;
}

interface HookArgs {
  namespace: string;
  enabled: boolean;
  /** A 400 to show instead of fetching: an unknown key, or a required field missing while enabled. */
  argError: ArtifactsError | null;
}

const NAMESPACE_REQUIRED = '`namespace` is required: pass it or set namespace on <ArtifactsProvider>';

/** A 400 for a call in the old positional form (`useRepos('team-a')`), whose string would otherwise read as unknown keys `0`, `1`, …. */
function positionalCallError(hook: string, args: unknown, keys: ReadonlyArray<string>): ArtifactsError | null {
  if (typeof args !== 'string') {
    return null;
  }
  const example = keys.includes('namespace') ? `{ namespace: '${args}'${keys.includes('repo') ? ', repo' : ''} }` : '{ … }';
  return createArtifactsError(`${hook} takes one object: ${hook}(${example})`, 400);
}

/**
 * Reads a hook's one object argument. A hook whose `keys` include `namespace`
 * needs one, from the argument or the provider. A required field never makes
 * the hook wait: missing while enabled, it is an error and nothing is fetched.
 */
function readHookArgs(
  hook: string,
  args: HookScope | undefined,
  provider: string | undefined,
  keys: ReadonlyArray<string>,
  required: Readonly<Record<string, string | NamespaceScope | undefined>> = {}
): HookArgs {
  const namespace = args?.namespace || provider || '';
  // `ref: ''` is the default branch, not a missing ref.
  const missing = Object.entries(required).find(([field, value]) => !value && !(field === 'ref' && value === ''))?.[0];
  const argError =
    positionalCallError(hook, args, keys) ??
    unknownOptionError(hook, args, [...keys, 'enabled']) ??
    (keys.includes('namespace') && !namespace
      ? createArtifactsError(`${hook}: ${NAMESPACE_REQUIRED}, or pass enabled: false to wait`, 400)
      : null) ??
    (missing ? createArtifactsError(`${hook}: \`${missing}\` is required; pass enabled: false to wait`, 400) : null);
  return { namespace, enabled: args?.enabled !== false, argError };
}

/** A mutation hook's namespace, and a 400 for `mutate` to reject with: an unknown key, no namespace, or a missing `repo`. */
function readMutationArgs(
  hook: string,
  args: { namespace?: string | undefined; repo?: string | undefined } | undefined,
  provider: string | undefined,
  keys: ReadonlyArray<string>
) {
  const namespace = args?.namespace || provider || '';
  const argError =
    positionalCallError(hook, args, keys) ??
    unknownOptionError(hook, args, keys) ??
    (namespace ? null : createArtifactsError(`${hook}: ${NAMESPACE_REQUIRED}`, 400)) ??
    (keys.includes('repo') && !args?.repo ? createArtifactsError(`${hook}: \`repo\` is required`, 400) : null);
  return { namespace, argError };
}

/** `definition`, or one whose `mutate` rejects with `argError`. */
function guardMutation<TVariables, TResult>(
  definition: ArtifactsMutation<TVariables, TResult>,
  argError: ArtifactsError | null
): ArtifactsMutation<TVariables, TResult> {
  return argError ? { ...definition, run: () => Promise.reject(argError) } : definition;
}

/** The same keys and tags as `@cloudflare/artifacts/store`, for external caches and `useInvalidateArtifacts`. */
export { artifactsQueryKeys, artifactsTags };
export type { ArtifactsInvalidateTarget, ArtifactsTag, CreateFromTemplateVariables };

interface ArtifactsContextValue {
  client: ArtifactsClient;
  store: ArtifactsStore;
  queries: ArtifactsQueries;
  mutations: ArtifactsMutations;
  namespace?: string;
}

const ArtifactsContext = createContext<ArtifactsContextValue | null>(null);

export type ArtifactsProviderProps = (
  | { client: ArtifactsClient; config?: never; baseUrl?: never }
  /**
   * The provider keeps one client (and its cache) while the config stays the
   * same: same `transport` object, same bindings, same URL, token and header
   * values, same `engine` values. `fetch` and a `headers` function may be
   * inline: each request calls the latest one, and a new function does not
   * start over. A changed value, such as a new `Authorization` header, starts
   * a new client with an empty cache.
   */
  | { config: ArtifactsClientConfig; client?: never; baseUrl?: string }
  /**
   * Where your `createArtifactsHandler` proxy is mounted. A new value starts a
   * new client with an empty cache. Without `baseUrl`, `client` or `config`,
   * the provider uses `/api/artifacts` on the page's origin.
   */
  | { baseUrl?: string; client?: never; config?: never }
) & {
  /**
   * The namespace a hook reads when its argument names none, such as
   * `useRepos()`, and that `useArtifactsLoaders()` reads when a call names
   * none (`namespace: ''`, `namespaces: []`). Without it, every hook and
   * loader call must name its namespace: one that does not gets a 400 error
   * and reads nothing. `''` counts as none.
   */
  namespace?: string;
  /**
   * Who the data is for, such as the signed-in user's id and permission scope.
   * A change remounts all children (including local state) and empties the
   * React cache, the agent context tray, and the client's commit, tree, blob
   * and ref cache (with `config`, it starts a new client). A shared `client`
   * remembers the last value (`client.setSession`), so a remount with another
   * user empties it too. Set it whenever the user can change: a new `fetch` or
   * `headers` function does not tell the provider the user changed. A
   * transport that holds a token forgets it (`resetSession`:
   * `createTokenTransport` calls `getToken` again), so `getToken` must return
   * the new user's. A shared client serves one user at a time: for two users
   * on one screen, give each provider its own client or `config`.
   */
  sessionKey?: string | number | null;
  children: ReactNode;
};

function sameEntries<T>(a: Readonly<Record<string, T>> | undefined, b: Readonly<Record<string, T>> | undefined): boolean {
  if (a === b) {return true;}
  if (!a || !b) {return false;}
  const aEntries = Object.entries(a);
  return aEntries.length === Object.keys(b).length && aEntries.every(([key, value]) => b[key] === value);
}

function sameEngine(a: ArtifactsEngineOptions | undefined, b: ArtifactsEngineOptions | undefined): boolean {
  if (a === b) {return true;}
  const { allowTemplateUrl: aTemplates, ...aRest } = a ?? {};
  const { allowTemplateUrl: bTemplates, ...bRest } = b ?? {};
  const aHosts = aTemplates?.hosts ?? [];
  const bHosts = bTemplates?.hosts ?? [];
  return (
    sameEntries<unknown>(aRest, bRest) &&
    (aTemplates === undefined) === (bTemplates === undefined) &&
    aHosts.length === bHosts.length &&
    aHosts.every((host, index) => host === bHosts[index])
  );
}

/**
 * Whether two configs build the same client, so an inline `config` object keeps
 * its client and cache across renders, and a new token, header or transport
 * gets a new one. Functions (`fetch`, `headers`) compare by identity.
 */
function sameClientConfig(a: ArtifactsClientConfig, b: ArtifactsClientConfig): boolean {
  if (!sameEngine(a.engine, b.engine)) {return false;}
  if ('transport' in a || 'transport' in b) {
    return 'transport' in a && 'transport' in b && a.transport === b.transport;
  }
  // `fetch` and a `headers` function are read through `liveFunctions` per
  // request, but only when the client was built with one.
  if (a.baseUrl !== b.baseUrl || Boolean(a.fetch) !== Boolean(b.fetch)) {return false;}
  if (typeof a.headers === 'function' || typeof b.headers === 'function') {
    return typeof a.headers === 'function' && typeof b.headers === 'function';
  }
  return sameEntries(a.headers, b.headers);
}

interface ConfigFunctions {
  fetch?: typeof fetch;
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
}

/** The latest render's `fetch` and `headers` function, for requests to call when they run. */
class LiveFunctions {
  private latest: ConfigFunctions;
  constructor(initial: ConfigFunctions) {
    this.latest = initial;
  }
  set(next: ConfigFunctions): void {
    this.latest = next;
  }
  get current(): ConfigFunctions {
    return this.latest;
  }
}

function functionsOf(config: ArtifactsClientConfig | null): ConfigFunctions {
  if (!config || 'transport' in config) {
    return {};
  }
  const headers = typeof config.headers === 'function' ? config.headers : undefined;
  return { fetch: config.fetch, headers };
}

/** The config with `fetch` and a `headers` function that call the latest render's, so inline ones keep the client. */
function withLiveFunctions(config: ArtifactsClientConfig, live: LiveFunctions): ArtifactsClientConfig {
  if ('transport' in config) {
    return config;
  }
  const fetchLatest: typeof fetch = (input, init) => {
    const current = live.current.fetch;
    return current ? current(input, init) : globalThis.fetch(input, init);
  };
  const fetchOption = config.fetch ? { fetch: fetchLatest } : {};
  const headers = typeof config.headers === 'function' ? () => live.current.headers?.() ?? {} : config.headers;
  return { ...config, ...fetchOption, headers };
}

/**
 * A copy of the config to build the client from and compare against. An app
 * that edits its config object in place (a new `baseUrl` and `Authorization`)
 * then gets a new client, and the old one never sees the new credential.
 */
function snapshotConfig(config: ArtifactsClientConfig): ArtifactsClientConfig {
  const engine = config.engine && {
    ...config.engine,
    allowTemplateUrl: config.engine.allowTemplateUrl && { hosts: [...config.engine.allowTemplateUrl.hosts] },
  };
  if ('transport' in config) {
    return { ...config, engine };
  }
  const headers = config.headers && typeof config.headers === 'object' ? { ...config.headers } : config.headers;
  return { ...config, headers, engine };
}

interface ManagedClient {
  config: ArtifactsClientConfig;
  sessionKey: string | number | null;
  client: ArtifactsClient;
  live: LiveFunctions;
}

function manage(config: ArtifactsClientConfig, sessionKey: string | number | null): ManagedClient {
  const snapshot = snapshotConfig(config);
  const live = new LiveFunctions(functionsOf(config));
  return { config: snapshot, sessionKey, client: createArtifactsClient(withLiveFunctions(snapshot, live)), live };
}

/** The config to build a client from: `config` with the provider's `baseUrl`, or `{}` for the same-origin default. */
function providerConfig(config: ArtifactsClientConfig | undefined, baseUrl: string | undefined): ArtifactsClientConfig {
  if (baseUrl === undefined) {
    return config ?? {};
  }
  if (!config) {
    return { baseUrl };
  }
  if ('transport' in config) {
    throw new Error('ArtifactsProvider: drop `baseUrl`; `config.transport` already decides where requests go.');
  }
  if (config.baseUrl !== undefined) {
    throw new Error('ArtifactsProvider: pass `baseUrl` or `config.baseUrl`, not both; drop one.');
  }
  return { ...config, baseUrl };
}

/** The provider's own `client`, or the config to build one from. */
function clientSource(props: ArtifactsProviderProps): { client: ArtifactsClient; config: null } | { client: null; config: ArtifactsClientConfig } {
  if (!props.client) {
    return { client: null, config: providerConfig(props.config, props.baseUrl) };
  }
  if (props.baseUrl !== undefined) {
    throw new Error('ArtifactsProvider: pass `client` or `baseUrl`, not both; drop `baseUrl` and build the client with it.');
  }
  return { client: props.client, config: null };
}

/**
 * Gives the hooks below a client and a cache: your `client`, one built from
 * `config` or `baseUrl`, or one for `/api/artifacts` on the page's origin.
 * Pass `sessionKey` (the signed-in user's id) so a new user never sees the
 * last one's data.
 */
export function ArtifactsProvider(props: ArtifactsProviderProps) {
  const { client: explicitClient, config } = clientSource(props);

  const sessionKey = props.sessionKey ?? null;
  const namespace = props.namespace || undefined;

  // Each managed client has its own LiveFunctions, filled from the config it
  // was made from: a client made for one user never calls another's `fetch`
  // or `headers`, and a new client's first request already uses its own.
  const [managed, setManaged] = useState<ManagedClient | null>(() => (config ? manage(config, sessionKey) : null));

  let client: ArtifactsClient;
  let current: ManagedClient | null = null;
  if (explicitClient) {
    client = explicitClient;
  } else {
    if (managed && managed.sessionKey === sessionKey && sameClientConfig(managed.config, config)) {
      current = managed;
    } else {
      current = manage(config, sessionKey);
      setManaged(current);
    }
    client = current.client;
  }

  // The latest inline `fetch` and `headers` for the client in use, before any
  // child's layout or passive effect can make a request with it.
  useInsertionEffect(() => {
    current?.live.set(functionsOf(config));
  });

  // A shared client keeps commits, trees and blobs across sessions; the client
  // remembers whom they are for, so a remount (sign-out, `key={user.id}`) or a
  // switch back to an earlier client empties them too. When the new session
  // commits, before any child's effect reads: not during render, where a
  // pending transition would empty it early and the old screen would refill it.
  // A managed client is new and empty, but a `config.transport` it shares with
  // the last one still forgets that user's token here (`resetSession`).
  useInsertionEffect(() => {
    client.setSession(sessionKey);
  }, [client, sessionKey]);

  // A new client or session gets a new, empty store, so no one sees the last
  // user's data. Not `store.setSession`: it notifies subscribers, which React
  // forbids while it renders, and render is where the switch must happen.
  const session = useMemo<ArtifactsContextValue>(
    () => ({
      client,
      store: createArtifactsStore({ sessionKey, client }),
      queries: createArtifactsQueries(client),
      mutations: createArtifactsMutations(client),
    }),
    [client, sessionKey]
  );
  const value = useMemo(() => (namespace === undefined ? session : { ...session, namespace }), [session, namespace]);

  // Loader consumers keep their own rows, selections and in-flight effects.
  // React coerces keys to strings, so distinguish numeric and text identities.
  const key = `${typeof sessionKey}:${sessionKey}`;
  return createElement(ArtifactsContext.Provider, { key, value }, props.children);
}

function useArtifactsContext(): ArtifactsContextValue {
  const ctx = useContext(ArtifactsContext);
  if (!ctx) {
    throw new Error('Artifacts hooks must be used inside <ArtifactsProvider>.');
  }
  return ctx;
}

/** The provider's client, for calls the hooks don't cover. */
export function useArtifactsClient(): ArtifactsClient {
  return useArtifactsContext().client;
}

interface LoaderScope {
  namespace?: string;
  namespaces?: ReadonlyArray<string>;
}

/** `load`, rejecting with a 400 and reading nothing when a call names no namespace (`namespace: ''`, `namespaces: []`). */
function needNamespace<T, Args extends LoaderScope>(load: ArtifactsLoader<T, Args>): ArtifactsLoader<T, Args> {
  return (args, options) => {
    const named = args.namespaces ? args.namespaces.length > 0 && args.namespaces.every(Boolean) : Boolean(args.namespace);
    return named ? load(args, options) : Promise.reject(createArtifactsError(`useArtifactsLoaders: ${NAMESPACE_REQUIRED}`, 400));
  };
}

function requireNamespace(loaders: ArtifactsLoaders): ArtifactsLoaders {
  return {
    repos: needNamespace(loaders.repos),
    searchRepos: needNamespace(loaders.searchRepos),
    repo: needNamespace(loaders.repo),
    refs: needNamespace(loaders.refs),
    tree: needNamespace(loaders.tree),
    file: needNamespace(loaders.file),
    paths: needNamespace(loaders.paths),
    commits: needNamespace(loaders.commits),
    commit: needNamespace(loaders.commit),
    commitDiff: needNamespace(loaders.commitDiff),
    compare: needNamespace(loaders.compare),
  };
}

/**
 * `createArtifactsLoaders` on the provider's client and `namespace`, for the
 * Kumo Artifacts block: `<Artifacts {...useArtifactsLoaders()} />`. Includes
 * `namespace` only when the provider sets one; without it, a call that names
 * no namespace (`namespace: ''`, `namespaces: []`) rejects with a 400 and
 * reads nothing. Calling the hook reads nothing. The object keeps its
 * identity until the client, `sessionKey` or `namespace` changes. Loaders do
 * not share the hooks' cache: each call reads again.
 */
export function useArtifactsLoaders(): ArtifactsLoaders & { namespace?: string } {
  const { client, store, namespace } = useArtifactsContext();
  // `store` is new for each session, so a new `sessionKey` on a shared client also gives new loaders.
  return useMemo(() => {
    if (namespace === undefined) {
      return requireNamespace(createArtifactsLoaders(client));
    }
    return { ...createArtifactsLoaders(client, { namespace }), namespace };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `store` marks the session.
  }, [client, store, namespace]);
}

/**
 * Refetches every mounted query matching `target` — a key prefix (such as
 * `artifactsQueryKeys.refs(ns, repo)`), `{ tags: [artifactsTags.repo(ns, repo)] }`
 * to refresh every view of a repo at once, or a predicate on the key — and
 * marks unmounted ones stale. Call it after a push or anything else the hooks
 * can't see. No target means every Artifacts query.
 */
export function useInvalidateArtifacts(): (target?: ArtifactsInvalidateTarget) => void {
  const { store } = useArtifactsContext();
  return useCallback((target?: ArtifactsInvalidateTarget) => store.invalidate(target), [store]);
}

export interface QueryState<T> {
  data: T | undefined;
  error: ArtifactsError | null;
  isLoading: boolean;
  isFetching: boolean;
  /** True while showing the previous key's `data` after a param change in the same query; disable paging buttons while true. */
  isPreviousData: boolean;
  refetch: () => void;
}

/**
 * Runs `query` in the provider's store. Its `fetch` gets a signal that aborts
 * once no mounted component needs the result. With `argError` (from
 * `readHookArgs`), the query shows that 400 instead of running. When
 * `scope` is given, changing params within the same `scope` (and store) keeps
 * the previous result on screen (`isFetching: true`) until the new key settles.
 */
function useStoreQuery<T>(
  query: ArtifactsQuery<T>,
  enabled = true,
  argError: ArtifactsError | null = null,
  scope?: string
): QueryState<T> {
  const { store } = useArtifactsContext();
  const hasArgError = argError !== null;
  const key = JSON.stringify(query.key);
  const subscribe = useCallback(
    (listener: () => void) => (enabled && !hasArgError ? store.subscribe(query.key, listener) : () => {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `query.key`.
    [store, key, enabled, hasArgError]
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const getSnapshot = useCallback(() => store.getSnapshot<T>(query.key), [store, key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [previous, setPrevious] = useState<{ store: ArtifactsStore; scope: string; key: string; data: T } | null>(null);

  if ((!enabled || hasArgError || snapshot.error) && previous !== null) {
    setPrevious(null);
  } else if (
    enabled &&
    !hasArgError &&
    !snapshot.error &&
    scope !== undefined &&
    snapshot.data !== undefined &&
    (previous?.store !== store || previous.scope !== scope || previous.key !== key || previous.data !== snapshot.data)
  ) {
    setPrevious({ store, scope, key, data: snapshot.data });
  }

  // Not keyed on `data`: a 401/403/404 that drops the data must not fetch again.
  // Invalidation bumps `version`.
  useEffect(() => {
    if (enabled && !hasArgError) {
      store.ensure(query);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key, enabled, hasArgError, snapshot.version]);

  const refetch = useCallback(() => {
    if (!enabled || hasArgError) {return;}
    void store.fetch(query, { force: true }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key, enabled, hasArgError]);

  if (!enabled) {
    return { data: undefined, error: null, isLoading: false, isFetching: false, isPreviousData: false, refetch };
  }
  if (argError) {
    return { data: undefined, error: argError, isLoading: false, isFetching: false, isPreviousData: false, refetch };
  }

  const keepingPrevious =
    snapshot.data === undefined &&
    !snapshot.error &&
    scope !== undefined &&
    previous !== null &&
    previous.store === store &&
    previous.scope === scope &&
    previous.key !== key;
  const data = keepingPrevious ? previous.data : snapshot.data;
  return {
    data,
    error: snapshot.error,
    isLoading: data === undefined && !snapshot.error,
    isFetching: snapshot.isFetching || keepingPrevious,
    isPreviousData: keepingPrevious,
    refetch,
  };
}

export interface MutationState<TVariables, TResult> {
  mutate: (variables: TVariables) => Promise<TResult>;
  data: TResult | undefined;
  error: ArtifactsError | null;
  isPending: boolean;
  reset: () => void;
}

/** `definition` must keep its identity across renders (`useMemo`), so `mutate` does. Its `resource` scopes the result. */
function useAsyncMutation<TVariables, TResult>(definition: ArtifactsMutation<TVariables, TResult>): MutationState<TVariables, TResult> {
  // State belongs to the store (one client and session) that started it: a new
  // one hides the last user's results, such as a plaintext token, at once.
  const { store } = useArtifactsContext();
  // One controller per store and resource: another repo's form starts empty, not with this one's token.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- a new resource gets a new, empty controller.
  const controller = useMemo(() => store.mutation<TResult>(), [store, definition.resource]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const reset = useCallback(() => controller.reset(), [controller]);
  const mutate = useCallback((variables: TVariables) => controller.mutate(definition, variables), [controller, definition]);
  return { mutate, data: state.data, error: state.error, isPending: state.isPending, reset };
}

// -----------------------------------------------------------------------------
// Queries
//
// Each takes one object. It fetches while `enabled` is true or left out; pass
// `enabled: false` to wait. A required field (or a namespace, from the object
// or the provider) missing while enabled is a 400 `error`, not a wait.
// -----------------------------------------------------------------------------

/** One page of namespaces. Refetched after `useCreateNamespace` and `useDeleteNamespace`. Fetches while `enabled` is true or left out. */
export function useNamespaces(
  args?: ListNamespacesParams & { enabled?: boolean }
): QueryState<PaginatedResult<ArtifactNamespace>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { enabled, argError } = readHookArgs('useNamespaces', args, provider, LIST_NAMESPACES_KEYS);
  const { enabled: _enabled, ...params } = args ?? {};
  return useStoreQuery(queries.namespaces(params), enabled, argError, 'namespaces');
}

/** One namespace, with its repo count. Fetches while `enabled` is true or left out. */
export function useNamespace(args?: HookScope): QueryState<ArtifactNamespace> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useNamespace', args, provider, ['namespace']);
  return useStoreQuery(queries.namespace(namespace), enabled, argError);
}

/**
 * One page of repos in the namespace, `{ items, hasMore }`. Refetched after
 * create, fork, import and delete. Fetches while `enabled` is true or left out.
 */
export function useRepos(args?: HookScope & ListReposParams): QueryState<PaginatedResult<ArtifactRepo>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useRepos', args, provider, ['namespace', ...LIST_REPOS_KEYS]);
  const { namespace: _namespace, enabled: _enabled, ...params } = args ?? {};
  return useStoreQuery(queries.repos(namespace, params), enabled, argError, JSON.stringify(['repos', namespace]));
}

/**
 * One page of repos from several namespaces, or `'all'`, in one order; each
 * item has its `namespace`. `data.errors` names namespaces that failed (show
 * the rest and say what is missing); `error` is set only when all failed (a
 * denial or a missing namespace before any other error), or for 413 past
 * `maxNamespaces`. Pass `scope: [ns]` for one namespace, so a scope picker
 * needs one hook. Refetched after create, fork, import and delete. Fetches
 * while `enabled` is true or left out; `scope` is required.
 */
export function useReposAcross(
  args: { scope: NamespaceScope | undefined; enabled?: boolean } & ListReposAcrossParams
): QueryState<ReposAcrossPage> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { enabled, argError } = readHookArgs('useReposAcross', args, provider, ['scope', ...LIST_REPOS_ACROSS_KEYS], { scope: args.scope });
  const { scope, enabled: _enabled, ...params } = args;
  const scopeId = scope === 'all' ? '*' : [...new Set(scope ?? [])].sort().join(',');
  return useStoreQuery(queries.reposAcross(scope ?? [], params), enabled, argError, JSON.stringify(['reposAcross', scopeId]));
}

/**
 * Repo metadata. Don't open `data.default_branch`: it can be wrong after an
 * import. Use `useRefs().data?.defaultBranch`. Fetches while `enabled` is
 * true or left out.
 */
export function useRepo(args: HookScope & { repo: string | undefined }): QueryState<ArtifactRepo> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useRepo', args, provider, ['namespace', 'repo'], { repo: args.repo });
  return useStoreQuery(queries.repo(namespace, args.repo ?? ''), enabled, argError);
}

/**
 * Branches, tags and the real default branch. Use `data.defaultBranch` (or
 * `'HEAD'`), not `repo.default_branch`. From a branch picker, pass
 * `` `refs/heads/${branch.name}` `` as `ref`: a plain name loses to a
 * same-named tag, like git. Fetches while `enabled` is true or left out.
 */
export function useRefs(args: HookScope & { repo: string | undefined }): QueryState<ArtifactRefs> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useRefs', args, provider, ['namespace', 'repo'], { repo: args.repo });
  return useStoreQuery(queries.refs(namespace, args.repo ?? ''), enabled, argError);
}

export interface CommitsState extends QueryState<PaginatedResult<ArtifactCommit>> {
  /**
   * Appends the next `limit` older commits to `data.items`. Does nothing
   * without `data.hasMore` or while a page is loading. `data` keeps the loaded
   * commits while the next page loads (`isFetching` is true). When that page
   * fails, `data` keeps them too and `error` says why; `loadOlder` tries the
   * page again. A 401, 403 or 404 drops them.
   */
  loadOlder: () => void;
}

/**
 * History newest first, `limit` (default 50) commits per page, with "Load
 * older" through `loadOlder`. Older pages are read from the tip the first page
 * showed, so a push while the user reads does not shift or repeat commits;
 * `refetch` reloads every loaded page from the current tip. Omit `ref` for the
 * default branch (don't pass `refs.data?.defaultBranch`, which starts
 * `undefined` and fetches twice). Fetches while `enabled` is true or left out.
 */
export function useCommits(args: HookScope & { repo: string | undefined } & ListCommitsParams): CommitsState {
  const { store, queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useCommits', args, provider, ['namespace', 'repo', ...LIST_COMMITS_KEYS], { repo: args.repo });
  const { namespace: _namespace, repo = '', enabled: _enabled, ...params } = args;
  const commits = queries.commits(namespace, repo, params);
  const query = useStoreQuery(commits, enabled, argError, JSON.stringify(['commits', namespace, repo]));
  const key = JSON.stringify(commits.key);
  const hasArgError = argError !== null;

  const loadOlder = useCallback(() => {
    if (enabled && !hasArgError) {
      void store.loadMore(commits).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `commits`.
  }, [enabled, hasArgError, store, key]);

  return { ...query, loadOlder };
}

/** One commit by full hash. Never refetched, since a hash never changes. Fetches while `enabled` is true or left out. */
export function useCommit(args: HookScope & { repo: string | undefined; hash: string | undefined }): QueryState<ArtifactCommit> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useCommit', args, provider, ['namespace', 'repo', 'hash'], { repo: args.repo, hash: args.hash });
  return useStoreQuery(queries.commit(namespace, args.repo ?? '', args.hash ?? ''), enabled, argError);
}

/**
 * A folder: `hash` (a 40-character tree hash, such as `entry.hash` from its
 * parent), or `ref` and `path`. `ref` left out or `''` is the default branch,
 * `path` left out or `''` the root.
 */
interface TreeArgs extends HookScope {
  repo: string | undefined;
  ref?: string | undefined;
  path?: string | undefined;
  hash?: string | undefined;
}

const TREE_ARG_KEYS = ['namespace', 'repo', 'hash', ...TREE_REF_KEYS];

function treeTarget({ ref, path, hash }: TreeArgs): TreeTarget {
  return hash || { ...(ref !== undefined && { ref }), ...(path !== undefined && { path }) };
}

/**
 * One folder's entries. Read a folder when the user opens it, for a file
 * browser on any size of repo. Fetches while `enabled` is true or left out.
 */
export function useTree(args: TreeArgs): QueryState<ReadonlyArray<ArtifactTreeEntry>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useTree', args, provider, TREE_ARG_KEYS, { repo: args.repo });
  return useStoreQuery(queries.tree(namespace, args.repo ?? '', treeTarget(args)), enabled, argError);
}

/**
 * Every file under a folder (as for `useTree`), read up front within
 * `maxDepth`, `maxEntries` and `maxTreeReads` (else a 413 `error`). For big
 * repos use `useTree` per folder. Fetches while `enabled` is true or left out.
 */
export function useFileTree(args: TreeArgs & FileTreeOptions): QueryState<ReadonlyArray<ArtifactTreeNode>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useFileTree', args, provider, [...TREE_ARG_KEYS, ...FILE_TREE_KEYS], { repo: args.repo });
  const { namespace: _namespace, repo = '', ref: _ref, path: _path, hash, enabled: _enabled, ...limits } = args;
  return useStoreQuery(
    queries.fileTree(namespace, repo, treeTarget(args), limits),
    enabled,
    argError,
    JSON.stringify(['fileTree', namespace, repo, hash ?? ''])
  );
}

/**
 * All file paths under a folder (as for `useTree`; by default the default
 * branch's root), within `maxDepth`, `maxEntries` and `maxTreeReads` (else a
 * 413 `error`). Through the proxy it is one request: the handler lists the
 * tree. Fetches while `enabled` is true or left out.
 */
export function useFilePaths(args: TreeArgs & FileTreeOptions): QueryState<ReadonlyArray<string>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useFilePaths', args, provider, [...TREE_ARG_KEYS, ...FILE_TREE_KEYS], { repo: args.repo });
  const { namespace: _namespace, repo = '', ref: _ref, path: _path, hash: _hash, enabled: _enabled, ...limits } = args;
  return useStoreQuery(
    queries.filePaths(namespace, repo, treeTarget(args), limits),
    enabled,
    argError,
    JSON.stringify(['filePaths', namespace, repo])
  );
}

const DEFAULT_USE_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A file at `ref` and `path`; `file` is a File-like object with `name` and
 * `contents`. Pass `'HEAD'` or `''` as `ref` for the default branch; with
 * `blobHash` the blob is read by hash and `ref` may be left out. `maxBytes`
 * defaults to 4 MiB (bigger files return a 413 error instead of being read
 * whole); pass a bigger number to opt out. Fetches while `enabled` is true or left out.
 */
export function useFile(
  args: HookScope & { repo: string | undefined; ref: string | undefined; path: string | undefined; blobHash?: string; maxBytes?: number }
): QueryState<ArtifactFileResult> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs(
    'useFile',
    args,
    provider,
    ['namespace', 'repo', ...GET_FILE_KEYS],
    args.blobHash ? { repo: args.repo, path: args.path } : { repo: args.repo, ref: args.ref, path: args.path }
  );
  const { repo = '', path = '', blobHash, maxBytes } = args;
  const state = useStoreQuery(
    // `ref` is a label and cache key only when `blobHash` is set.
    queries.file(namespace, repo, { ref: args.ref ?? blobHash ?? '', path, blobHash, maxBytes: maxBytes ?? DEFAULT_USE_FILE_MAX_BYTES }),
    enabled,
    argError,
    JSON.stringify(['file', namespace, repo, path])
  );
  const usedDefaultCap = maxBytes === undefined;
  const defaultCapError = useMemo(
    () =>
      usedDefaultCap && state.error?.message === overMaxBytes(DEFAULT_USE_FILE_MAX_BYTES).message
        ? createArtifactsError('useFile reads at most 4 MiB by default; pass maxBytes to read more', 413)
        : null,
    [usedDefaultCap, state.error]
  );
  return defaultCapError ? { ...state, error: defaultCapError } : state;
}

/**
 * What one commit (`hash`) changed, with a unified patch per file. Check
 * `file.kind` and `truncated`; see `DiffOptions` for the limits. Fetches
 * while `enabled` is true or left out.
 */
export function useCommitDiff(
  args: HookScope & { repo: string | undefined; hash: string | undefined } & DiffOptions
): QueryState<ArtifactCommitDiff> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useCommitDiff', args, provider, ['namespace', 'repo', 'hash', ...DIFF_KEYS], { repo: args.repo, hash: args.hash });
  const { namespace: _namespace, repo = '', hash = '', enabled: _enabled, ...limits } = args;
  return useStoreQuery(queries.commitDiff(namespace, repo, hash, limits), enabled, argError, JSON.stringify(['commitDiff', namespace, repo, hash]));
}

/**
 * Diff between two commit hashes, `base` and `head`, tip against tip. For a
 * pull request use `useCompareBranches`. Fetches while `enabled` is true or
 * left out.
 */
export function useCompareCommits(
  args: HookScope & { repo: string | undefined; base: string | undefined; head: string | undefined } & DiffOptions
): QueryState<ArtifactCompareDiff> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs(
    'useCompareCommits',
    args,
    provider,
    ['namespace', 'repo', 'base', 'head', ...DIFF_KEYS],
    { repo: args.repo, base: args.base, head: args.head }
  );
  const { namespace: _namespace, repo = '', base = '', head = '', enabled: _enabled, ...limits } = args;
  return useStoreQuery(
    queries.compareCommits(namespace, repo, base, head, limits),
    enabled,
    argError,
    JSON.stringify(['compareCommits', namespace, repo, base, head])
  );
}

/**
 * A pull-request compare of `head` against its merge base with `base`. Refs
 * move: after a push, call
 * `useInvalidateArtifacts()({ tags: [artifactsTags.repo(ns, repo)] })`.
 * Fetches while `enabled` is true or left out.
 */
export function useCompareBranches(
  args: HookScope & { repo: string | undefined; base: string | undefined; head: string | undefined } & CompareBranchesOptions
): QueryState<ArtifactBranchCompare> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs(
    'useCompareBranches',
    args,
    provider,
    ['namespace', 'repo', 'base', 'head', ...COMPARE_BRANCHES_KEYS],
    { repo: args.repo, base: args.base, head: args.head }
  );
  const { namespace: _namespace, repo = '', base = '', head = '', enabled: _enabled, ...limits } = args;
  return useStoreQuery(
    queries.compareBranches(namespace, repo, base, head, limits),
    enabled,
    argError,
    JSON.stringify(['compareBranches', namespace, repo, base, head])
  );
}

/**
 * Last commit per entry of the folder `path` (left out or `''` for the root),
 * for a file list's "last change" column. Pass the tip commit hash as `ref`
 * so the cached result stays correct after a push. Fetches while `enabled` is
 * true or left out.
 */
export function useLastChanges(
  args: HookScope & { repo: string | undefined; ref: string | undefined; path?: string } & LastChangesOptions
): QueryState<ArtifactLastChanges> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs(
    'useLastChanges',
    args,
    provider,
    ['namespace', 'repo', 'ref', 'path', ...LAST_CHANGES_KEYS],
    { repo: args.repo, ref: args.ref }
  );
  const { namespace: _namespace, repo = '', ref = '', path = '', enabled: _enabled, ...limits } = args;
  return useStoreQuery(
    queries.lastChanges(namespace, repo, ref, path, limits),
    enabled,
    argError,
    JSON.stringify(['lastChanges', namespace, repo, path])
  );
}

/**
 * One page of a repo's tokens, `{ items, hasMore, totalCount }`. Refetched
 * after `useCreateToken` and `useRevokeToken`. Fetches while `enabled` is true
 * or left out.
 */
export function useTokens(args: HookScope & { repo: string | undefined } & ListTokensParams): QueryState<PaginatedResult<ArtifactToken>> {
  const { queries, namespace: provider } = useArtifactsContext();
  const { namespace, enabled, argError } = readHookArgs('useTokens', args, provider, ['namespace', 'repo', ...LIST_TOKENS_KEYS], { repo: args.repo });
  const { namespace: _namespace, repo = '', enabled: _enabled, ...params } = args;
  return useStoreQuery(queries.tokens(namespace, repo, params), enabled, argError, JSON.stringify(['tokens', namespace, repo]));
}

// -----------------------------------------------------------------------------
// Mutations (each invalidates the tags its definition names)
// -----------------------------------------------------------------------------

/** Creates a namespace; `mutate(params)`. */
export function useCreateNamespace(): MutationState<CreateNamespaceParams, ArtifactNamespace> {
  const { mutations } = useArtifactsContext();
  return useAsyncMutation(useMemo(() => mutations.createNamespace(), [mutations]));
}

/** Deletes an empty namespace (one with repos fails with 409 10202); `mutate(namespace)`. */
export function useDeleteNamespace(): MutationState<string, void> {
  const { mutations } = useArtifactsContext();
  return useAsyncMutation(useMemo(() => mutations.deleteNamespace(), [mutations]));
}

/** Which namespace a mutation hook writes to; defaults to `<ArtifactsProvider namespace>`. With neither, `mutate` rejects with a 400. */
interface MutationScope {
  namespace?: string | undefined;
}

/** For a mutation hook on one repo; `mutate` rejects with a 400 while `repo` is missing. */
interface MutationRepoScope extends MutationScope {
  repo: string | undefined;
}

/**
 * The provider's `mutations[name]` for the hook's namespace (and repo), keeping
 * its identity while they stay the same. `mutate` rejects with a 400 for an
 * unknown key, no namespace, or a missing `repo`.
 */
function useScopedMutation<TVariables, TResult>(
  hook: string,
  args: MutationScope | MutationRepoScope | undefined,
  keys: ReadonlyArray<string>,
  make: (mutations: ArtifactsMutations, namespace: string, repo: string) => ArtifactsMutation<TVariables, TResult>
): ArtifactsMutation<TVariables, TResult> {
  const { mutations, namespace: provider } = useArtifactsContext();
  const { namespace, argError } = readMutationArgs(hook, args, provider, keys);
  const repo = (typeof args === 'object' && 'repo' in args && args.repo) || '';
  const reason = argError?.message;
  return useMemo(
    () => guardMutation(make(mutations, namespace, repo), reason === undefined ? null : createArtifactsError(reason, 400)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `make` is a fresh arrow each render; `hook` names it.
    [mutations, namespace, repo, reason, hook]
  );
}

/** Creates an empty repo; `mutate(params)`. Through the proxy the result has no `token` by default. */
export function useCreateRepo(args?: MutationScope): MutationState<CreateRepoParams, CreateRepoResult> {
  return useAsyncMutation(useScopedMutation('useCreateRepo', args, ['namespace'], (m, ns) => m.createRepo(ns)));
}

/** Copies `repo` into a new repo in the same namespace; `mutate({ name, ... })`. */
export function useForkRepo(args: MutationRepoScope): MutationState<ForkRepoParams, ForkRepoResult> {
  return useAsyncMutation(useScopedMutation('useForkRepo', args, ['namespace', 'repo'], (m, ns, repo) => m.forkRepo(ns, repo)));
}

/** Imports a git remote into a new repo; `mutate({ repo, url, ... })`. The proxy refuses it unless the handler allows it; use `useCreateFromTemplate` from a browser. */
export function useImportRepo(args?: MutationScope): MutationState<{ repo: string } & ImportRepoParams, CreateRepoResult> {
  return useAsyncMutation(useScopedMutation('useImportRepo', args, ['namespace'], (m, ns) => m.importRepo(ns)));
}

export interface CreateFromTemplateState extends MutationState<CreateFromTemplateVariables, CreateFromTemplateResult> {
  /**
   * `importing` while Artifacts copies the template (it reports no percentage,
   * so show elapsed time from `startedAt`), then `done` or `error`.
   * On `done`, check `data.outcome` before assuming this request created the repo.
   */
  phase: 'idle' | 'importing' | 'done' | 'error';
  /** `Date.now()` when the current import started, or `null`. */
  startedAt: number | null;
  /**
   * Why the last import failed, for a message the user can act on:
   * `url` (not https, credentials or port, bad branch or depth: 400),
   * `name_invalid` (400 10101), `forbidden` (host not in the server's
   * `allowTemplateUrl`, or `authorize` said no: 403), `name_taken` (409),
   * `still_importing` (an import into that name is already running: 409
   * 10302, so open the repo in a minute rather than pick another name),
   * `remote_unreachable` (private or missing remote, 422), `too_large`
   * (over 40 MB without `depth`, 413), else `other`.
   */
  failure: 'url' | 'name_invalid' | 'forbidden' | 'name_taken' | 'still_importing' | 'remote_unreachable' | 'too_large' | 'other' | null;
}

function templateFailure(error: ArtifactsError | null): CreateFromTemplateState['failure'] {
  if (!error) {
    return null;
  }
  const { status } = error;
  const code = error.code ?? 0;
  if (status === 400) {
    if (code === 10_101) {
      return 'name_invalid';
    }
    return error.message.startsWith('useCreateFromTemplate: ') ? 'other' : 'url';
  }
  if (status === 403) {
    return 'forbidden';
  }
  if (status === 409) {
    return code === 10_302 || code === 10_303 ? 'still_importing' : 'name_taken';
  }
  if (status === 422) {
    return 'remote_unreachable';
  }
  return status === 413 ? 'too_large' : 'other';
}

/**
 * Creates a repo from a template. On success the repo list is refetched;
 * `data.defaultBranch` is the real branch to open (not `repo.default_branch`).
 */
export function useCreateFromTemplate(args?: MutationScope): CreateFromTemplateState {
  const { store } = useArtifactsContext();
  const [started, setStarted] = useState<{ store: ArtifactsStore; resource: string; at: number } | null>(null);
  const base = useScopedMutation('useCreateFromTemplate', args, ['namespace'], (m, ns) => m.createFromTemplate(ns));
  const definition = useMemo((): ArtifactsMutation<CreateFromTemplateVariables, CreateFromTemplateResult> => {
    return {
      resource: base.resource,
      run: (vars) => {
        const wrongKey = unknownOptionError('useCreateFromTemplate', vars, ['repo', 'template', 'readOnly']);
        if (wrongKey) {
          return Promise.reject(wrongKey);
        }
        setStarted({ store, resource: base.resource, at: Date.now() });
        return base.run(vars);
      },
      invalidates: base.invalidates,
    };
  }, [base, store]);
  const mutation = useAsyncMutation(definition);
  const startedAt = started?.store === store && started.resource === definition.resource ? started.at : null;
  const phase = mutation.isPending ? 'importing' : mutation.error ? 'error' : mutation.data ? 'done' : 'idle';
  const { reset } = mutation;
  const resetAll = useCallback(() => {
    reset();
    setStarted(null);
  }, [reset]);
  return { ...mutation, reset: resetAll, phase, startedAt, failure: templateFailure(mutation.error) };
}

/** Deletes a repo; `mutate(repo)`. Every query of that repo is dropped, since the name can be reused. */
export function useDeleteRepo(args?: MutationScope): MutationState<string, DeleteResult> {
  return useAsyncMutation(useScopedMutation('useDeleteRepo', args, ['namespace'], (m, ns) => m.deleteRepo(ns)));
}

/** Mints a token for `repo`; `mutate({ scope, ttlSeconds? })`. `data.plaintext` is shown once and disappears with the session. */
export function useCreateToken(args: MutationRepoScope): MutationState<Omit<CreateTokenParams, 'repo'>, CreateTokenResult> {
  return useAsyncMutation(useScopedMutation('useCreateToken', args, ['namespace', 'repo'], (m, ns, repo) => m.createToken(ns, repo)));
}

export interface LineRange {
  start: number;
  end: number;
}

export interface UseCodeSelectionResult {
  range: LineRange | null;
  selection: ArtifactCodeSelection | null;
  setRange: (range: LineRange | null) => void;
  clear: () => void;
}

/**
 * Headless hook that turns a line-range selection (from any code viewer) into
 * a structured `ArtifactCodeSelection` for agent context.
 */
export function useCodeSelection(params: {
  /** Defaults to `<ArtifactsProvider namespace>`. With neither, `selection` stays `null`. */
  namespace?: string | undefined;
  repo: string;
  revision?: string;
  path?: string;
  contents?: string;
}): UseCodeSelectionResult {
  const ctx = useArtifactsContext();
  const namespace = params.namespace || ctx.namespace || '';
  const scopeKey = `${namespace}/${params.repo}@${params.revision ?? ''}/${params.path ?? ''}`;
  // A new session (the provider's store) clears the range, as a new file does.
  const { store } = ctx;
  const [state, setState] = useState<{ store: ArtifactsStore; key: string; range: LineRange | null }>({
    store,
    key: scopeKey,
    range: null,
  });

  const range = state.store === store && state.key === scopeKey ? state.range : null;

  const setRange = useCallback(
    (next: LineRange | null) => {
      setState({ store, key: scopeKey, range: next });
    },
    [store, scopeKey]
  );

  const clear = useCallback(() => {
    setState({ store, key: scopeKey, range: null });
  }, [store, scopeKey]);

  const selection = useMemo(() => {
    if (!range || !namespace || !params.revision || !params.path || params.contents === undefined) {
      return null;
    }
    return extractCodeSelection({
      namespace,
      repo: params.repo,
      revision: params.revision,
      path: params.path,
      contents: params.contents,
      startLine: range.start,
      endLine: range.end,
    });
  }, [range, namespace, params.repo, params.revision, params.path, params.contents]);

  return { range, selection, setRange, clear };
}

export interface UseAgentContextTrayResult {
  items: Array<ArtifactCodeSelection>;
  add: (selection: ArtifactCodeSelection) => void;
  /** Removes one selection, or every selection with this citation (any repo). */
  remove: (selection: ArtifactCodeSelection | string) => void;
  clear: () => void;
  /** Formats all attached selections into a Markdown prompt block. */
  toPromptBlock: () => string;
}

/** `citation` names no repo, so the same lines in a fork are a different selection. */
function trayKey(selection: ArtifactCodeSelection): string {
  return `${selection.namespace}/${selection.repo}:${selection.citation}`;
}

/**
 * Headless hook that manages a deduplicated list of `ArtifactCodeSelection`
 * attachments and formats them for an AI agent prompt. `initial` is read on
 * the first render only.
 */
export function useAgentContextTray(args?: { initial?: Array<ArtifactCodeSelection> }): UseAgentContextTrayResult {
  if (Array.isArray(args)) {
    throw new TypeError('useAgentContextTray takes one object: useAgentContextTray({ initial })');
  }
  // Attached code belongs to the provider's store (one client and session):
  // the next user starts with an empty tray, not the last one's snippets.
  const { store } = useArtifactsContext();
  const [state, setState] = useState<{ store: ArtifactsStore; items: Array<ArtifactCodeSelection> }>(() => ({ store, items: args?.initial ?? [] }));
  const items = useMemo(() => (state.store === store ? state.items : []), [state, store]);
  const update = useCallback(
    (next: (items: Array<ArtifactCodeSelection>) => Array<ArtifactCodeSelection>) =>
      setState((prev) => ({ store, items: next(prev.store === store ? prev.items : []) })),
    [store]
  );

  const add = useCallback((selection: ArtifactCodeSelection) => {
    update((prev) => [selection, ...prev.filter((item) => trayKey(item) !== trayKey(selection))]);
  }, [update]);

  const remove = useCallback((selection: ArtifactCodeSelection | string) => {
    update((prev) =>
      prev.filter((item) => (typeof selection === 'string' ? item.citation !== selection : trayKey(item) !== trayKey(selection)))
    );
  }, [update]);

  const clear = useCallback(() => update(() => []), [update]);
  const toPromptBlock = useCallback(() => formatAgentContext(items), [items]);

  return { items, add, remove, clear, toPromptBlock };
}

/** Revokes one of `repo`'s tokens; `mutate(tokenId)`. */
export function useRevokeToken(args: MutationRepoScope): MutationState<string, DeleteResult> {
  return useAsyncMutation(useScopedMutation('useRevokeToken', args, ['namespace', 'repo'], (m, ns, repo) => m.revokeToken(ns, repo)));
}
