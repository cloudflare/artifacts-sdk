import type { ArtifactsClient } from '../client.js';
import { LIST_COMMITS_KEYS, unknownOptionError } from '../options.js';
import type {
  ArtifactBranchCompare,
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
  ArtifactsTemplate,
  CompareBranchesOptions,
  CreateFromTemplateResult,
  CreateNamespaceParams,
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

/** A query's cache key: plain JSON values, starting with `'artifacts'`. */
export type ArtifactsQueryKey = ReadonlyArray<unknown>;

/** A label a mutation hits to say which cached reads it made stale. Build tags with `artifactsTags`. */
export type ArtifactsTag = string & { readonly __artifactsTag: true };

/**
 * One read, described without a cache: its key, how to fetch it, and the
 * tags that mark it stale. The built-in store runs these; so can TanStack
 * Query, SWR or any other cache.
 */
export interface ArtifactsQuery<T> {
  readonly key: ArtifactsQueryKey;
  /** Reads it. `signal` aborts the request. Rejects with an `ArtifactsError`. */
  readonly fetch: (signal: AbortSignal) => Promise<T>;
  /** A mutation whose `invalidates` returns one of these makes this read stale. */
  readonly invalidatedBy: ReadonlyArray<ArtifactsTag>;
  /**
   * Reads that stand or fall with this one. When this read answers 401, 403
   * or 404, every cached read with one of these tags loses its data and shows
   * the same error, and its read in flight is aborted: one history window
   * that is denied withdraws the repo's others.
   */
  readonly sharesAccess?: ReadonlyArray<ArtifactsTag>;
  /**
   * Called when this read is refreshed (invalidated, or fetched with
   * `force`), before any read starts again. Reads that resolve a branch or
   * `HEAD` drop the client's ref list for the repo here, so every view that
   * refreshes with them resolves against one new ref list. An external cache
   * calls it when it invalidates the query.
   */
  readonly onRefresh?: () => void;
  /**
   * Always `true`: what a read returns depends on who asks. A cache that
   * outlives a user switch must hold the session in its keys or be emptied.
   */
  readonly sessionScoped: true;
}

/**
 * A query whose result grows page by page (`store.loadMore`). `fetch` reads
 * page 1, so external caches that ignore paging still work with it.
 */
export interface ArtifactsPagedQuery<T> extends ArtifactsQuery<T> {
  /** Reads the next page after `previous`, returning the combined result. */
  readonly fetchNext: (previous: T, signal: AbortSignal) => Promise<T>;
  /** Reloads all `pages` loaded so far from the current tip. */
  readonly fetchReload: (pages: number, signal: AbortSignal) => Promise<T>;
  /** Whether another page exists. */
  readonly hasMore: (data: T) => boolean;
}

/** One write, described without a cache: how to run it, and which tags it makes stale. */
export interface ArtifactsMutation<TVariables, TResult> {
  /**
   * What it acts on, such as a token mint for one repo. A view whose resource
   * changes starts from an empty result, so a plaintext token minted for one
   * repo is never shown as another's.
   */
  readonly resource: string;
  readonly run: (variables: TVariables) => Promise<TResult>;
  /** Tags of the reads to refetch after `run` succeeds. */
  readonly invalidates: (variables: TVariables) => ReadonlyArray<ArtifactsTag>;
  /** Tags whose cached data is dropped at once instead of kept while refetching (such as a deleted repo). */
  readonly drops?: (variables: TVariables) => ReadonlyArray<ArtifactsTag>;
}

const tag = (...parts: ReadonlyArray<string>) => JSON.stringify(parts) as ArtifactsTag;

/** `[namespace, repo]` of an `artifactsTags.repo` tag, else `null`. */
export function repoOfTag(tag: ArtifactsTag): [string, string] | null {
  const parts: unknown = JSON.parse(tag);
  return Array.isArray(parts) && parts.length === 3 && parts[0] === 'repo' && typeof parts[1] === 'string' && typeof parts[2] === 'string' ? [parts[1], parts[2]] : null;
}

/** The tags queries carry and mutations hit. */
export const artifactsTags = {
  /** Namespace lists. */
  namespaces: tag('namespaces'),
  /** Every `reposAcross` page. */
  reposAcross: tag('reposAcross'),
  /** Repo lists of one namespace. */
  repos: (ns: string) => tag('repos', ns),
  /** Every read inside one repo, hash-keyed ones included. */
  repo: (ns: string, repo: string) => tag('repo', ns, repo),
  /** Token lists of one repo. */
  tokens: (ns: string, repo: string) => tag('tokens', ns, repo),
  /** Every commit history window of one repo, whatever its ref, limit or page. */
  history: (ns: string, repo: string) => tag('history', ns, repo),
};

function diffLimitsKey(limits: DiffOptions | undefined) {
  return [
    limits?.maxFiles ?? null,
    limits?.maxBlobBytes ?? null,
    limits?.maxTotalBytes ?? null,
    limits?.maxTreeReads ?? null,
    limits?.maxChangedPaths ?? null,
  ] as const;
}

function treeTargetKey(target: TreeTarget) {
  if (typeof target === 'string') {
    return [target] as const;
  }
  const ref = target.ref === undefined || target.ref === '' || target.ref === 'HEAD' ? '' : target.ref;
  const path = (target.path ?? '').split('/').filter((s) => s !== '' && s !== '.').join('/');
  return [ref, path] as const;
}

/**
 * Query keys for both the built-in store and external caches such as
 * TanStack Query. `createArtifactsQueries` uses the same ones.
 */
export const artifactsQueryKeys = {
  all: ['artifacts'] as const,
  namespaces: (params?: ListNamespacesParams) =>
    ['artifacts', 'namespaces', params?.limit ?? null, params?.cursor ?? null] as const,
  namespace: (ns: string) => ['artifacts', 'namespace', ns] as const,
  repos: (ns: string, params?: ListReposParams) =>
    [
      'artifacts',
      'repos',
      ns,
      params?.search ?? '',
      params?.sort ?? '',
      params?.direction ?? '',
      params?.limit ?? null,
      params?.cursor ?? null,
    ] as const,
  /** `'all'` is `'*'`, which no namespace can be named; names are sorted, so their order does not matter. */
  reposAcross: (scope: NamespaceScope, params?: ListReposAcrossParams) =>
    [
      'artifacts',
      'reposAcross',
      scope === 'all' ? '*' : [...new Set(scope)].sort().join(','),
      params?.search ?? '',
      params?.sort ?? '',
      params?.direction ?? '',
      params?.limit ?? null,
      params?.maxNamespaces ?? null,
      params?.cursor ?? null,
    ] as const,
  repo: (ns: string, repo: string) => ['artifacts', 'repo', ns, repo] as const,
  refs: (ns: string, repo: string) => ['artifacts', 'refs', ns, repo] as const,
  commits: (ns: string, repo: string, params?: ListCommitsParams) =>
    [
      'artifacts',
      'commits',
      ns,
      repo,
      params?.ref ?? '',
      params?.limit ?? null,
      params?.offset ?? null,
    ] as const,
  commit: (ns: string, repo: string, hash: string) =>
    ['artifacts', 'commit', ns, repo, hash] as const,
  tree: (ns: string, repo: string, target: TreeTarget) =>
    ['artifacts', 'tree', ns, repo, ...treeTargetKey(target)] as const,
  fileTree: (ns: string, repo: string, target: TreeTarget, limits?: FileTreeOptions) =>
    ['artifacts', 'fileTree', ns, repo, ...treeTargetKey(target), limits?.maxDepth ?? 64, limits?.maxEntries ?? null, limits?.maxTreeReads ?? null] as const,
  filePaths: (ns: string, repo: string, target: TreeTarget = {}, limits?: FileTreeOptions) =>
    ['artifacts', 'filePaths', ns, repo, ...treeTargetKey(target), limits?.maxDepth ?? 64, limits?.maxEntries ?? null, limits?.maxTreeReads ?? null] as const,
  file: (ns: string, repo: string, ref: string, path: string, blobHash?: string, maxBytes?: number) =>
    ['artifacts', 'file', ns, repo, ref, path, blobHash ?? '', maxBytes ?? null] as const,
  commitDiff: (ns: string, repo: string, hash: string, limits?: DiffOptions) =>
    ['artifacts', 'commitDiff', ns, repo, hash, ...diffLimitsKey(limits)] as const,
  compareCommits: (ns: string, repo: string, base: string, head: string, limits?: DiffOptions) =>
    ['artifacts', 'compareCommits', ns, repo, base, head, ...diffLimitsKey(limits)] as const,
  /** Refs move: after a push, `useInvalidateArtifacts()({ tags: [artifactsTags.repo(ns, repo)] })`. */
  compareBranches: (ns: string, repo: string, baseRef: string, headRef: string, options?: CompareBranchesOptions) =>
    ['artifacts', 'compareBranches', ns, repo, baseRef, headRef, ...diffLimitsKey(options), options?.maxCommits ?? null] as const,
  lastChanges: (ns: string, repo: string, ref: string, dirPath: string, maxCommits?: number, maxTreeReads?: number) =>
    ['artifacts', 'lastChanges', ns, repo, ref, dirPath, maxCommits ?? null, maxTreeReads ?? null] as const,
  tokens: (ns: string, repo: string, params?: ListTokensParams) =>
    [
      'artifacts',
      'tokens',
      ns,
      repo,
      params?.state ?? 'active',
      params?.page ?? 1,
      params?.perPage ?? 30,
    ] as const,
};

function query<T>(
  key: ArtifactsQueryKey,
  fetch: (signal: AbortSignal) => Promise<T>,
  invalidatedBy: ReadonlyArray<ArtifactsTag>,
  sharesAccess: ReadonlyArray<ArtifactsTag> = [],
  onRefresh?: () => void
): ArtifactsQuery<T> {
  return onRefresh ? { key, fetch, invalidatedBy, sharesAccess, onRefresh, sessionScoped: true } : { key, fetch, invalidatedBy, sharesAccess, sessionScoped: true };
}

/** `log` answers at most 1,000; 999 per request keeps the "has more" check exact. */
const COMMIT_WINDOW_CHUNK = 999;

/** `total` commits from `offset`, in requests of at most 999, so a long loaded history reloads whole. */
async function readCommitWindow(
  client: ArtifactsClient,
  ns: string,
  repo: string,
  ref: string | undefined,
  offset: number,
  total: number,
  signal: AbortSignal
): Promise<PaginatedResult<ArtifactCommit>> {
  const items: Array<ArtifactCommit> = [];
  const seen = new Set<string>();
  let hasMore = true;
  while (items.length < total && hasMore) {
    // Pin later chunks to the first chunk's tip so a push mid-reload neither repeats nor drops commits.
    const tip = items[0]?.hash;
    const page = await client.listCommits(
      ns,
      repo,
      tip
        ? { ref: tip, offset: items.length, limit: Math.min(total - items.length, COMMIT_WINDOW_CHUNK) }
        : { ref, offset, limit: Math.min(total, COMMIT_WINDOW_CHUNK) },
      { signal }
    );
    const before = items.length;
    for (const commit of page.items) {
      if (!seen.has(commit.hash)) {
        seen.add(commit.hash);
        items.push(commit);
      }
    }
    hasMore = page.hasMore;
    if (items.length === before) {
      break;
    }
  }
  return { items, hasMore };
}

/** Limits without `enabled`, so a hook can pass its options through: the client checks the rest. */
type Limits<T> = Omit<T, 'enabled'>;

/**
 * Every read the React hooks make, as `ArtifactsQuery` definitions on one
 * client. The hooks and the built-in store run these; an external cache can
 * too (see the Store guide).
 */
export function createArtifactsQueries(client: ArtifactsClient) {
  const repoTag = artifactsTags.repo;
  const forgetRefs = (ns: string, repo: string) => () => client.forgetRefs(ns, repo);
  return {
    namespaces: (params?: ListNamespacesParams): ArtifactsQuery<PaginatedResult<ArtifactNamespace>> =>
      query(artifactsQueryKeys.namespaces(params), (signal) => client.listNamespaces(params, { signal }), [artifactsTags.namespaces]),
    /** Refetched with namespace lists and with `ns`'s repo lists: its `repo_count` changes with them. */
    namespace: (ns: string): ArtifactsQuery<ArtifactNamespace> =>
      query(artifactsQueryKeys.namespace(ns), (signal) => client.getNamespace(ns, { signal }), [artifactsTags.namespaces, artifactsTags.repos(ns)]),
    repos: (ns: string, params?: ListReposParams): ArtifactsQuery<PaginatedResult<ArtifactRepo>> =>
      query(artifactsQueryKeys.repos(ns, params), (signal) => client.listRepos(ns, params, { signal }), [artifactsTags.repos(ns)]),
    reposAcross: (scope: NamespaceScope, params?: ListReposAcrossParams): ArtifactsQuery<ReposAcrossPage> =>
      query(artifactsQueryKeys.reposAcross(scope, params), (signal) => client.listReposAcross(scope, params, { signal }), [artifactsTags.reposAcross]),
    repo: (ns: string, repo: string): ArtifactsQuery<ArtifactRepo> =>
      query(artifactsQueryKeys.repo(ns, repo), (signal) => client.getRepo(ns, repo, { signal }), [repoTag(ns, repo)]),
    refs: (ns: string, repo: string): ArtifactsQuery<ArtifactRefs> =>
      query(artifactsQueryKeys.refs(ns, repo), (signal) => client.listRefs(ns, repo, { signal }), [repoTag(ns, repo)], [], forgetRefs(ns, repo)),
    /**
     * History newest first, `limit` (default 50) commits per page. Page 1 is
     * one `listCommits`. `store.loadMore` appends the next page from the tip
     * page 1 showed, so a push between pages neither shifts nor repeats
     * commits; a forced `fetch` reloads every loaded page from the current tip.
     */
    commits: (
      ns: string,
      repo: string,
      params?: ListCommitsParams
    ): ArtifactsPagedQuery<PaginatedResult<ArtifactCommit>> => {
      const limit = params?.limit ?? 50;
      const firstOffset = params?.offset ?? 0;
      const wrongKey = unknownOptionError('listCommits', params, LIST_COMMITS_KEYS);
      const base = query(
        artifactsQueryKeys.commits(ns, repo, params),
        (signal) =>
          wrongKey
            ? Promise.reject(wrongKey)
            : client.listCommits(ns, repo, { ...params, ref: params?.ref, offset: firstOffset, limit }, { signal }),
        [repoTag(ns, repo)],
        [artifactsTags.history(ns, repo)],
        forgetRefs(ns, repo)
      );
      return {
        ...base,
        fetchNext: async (previous, signal) => {
          if (wrongKey) {
            throw wrongKey;
          }
          const tip = previous.items[0]?.hash;
          // From the tip page 1 showed, not the branch: a push since then must not shift the offsets.
          const page = tip
            ? await client.listCommits(ns, repo, { ...params, ref: tip, offset: previous.items.length, limit }, { signal })
            : await client.listCommits(ns, repo, { ...params, ref: params?.ref, offset: firstOffset, limit }, { signal });
          const seen = new Set(previous.items.map((commit) => commit.hash));
          return { items: [...previous.items, ...page.items.filter((commit) => !seen.has(commit.hash))], hasMore: page.hasMore };
        },
        fetchReload: (pages, signal) =>
          wrongKey
            ? Promise.reject(wrongKey)
            : readCommitWindow(client, ns, repo, params?.ref, firstOffset, limit * pages, signal),
        hasMore: (data) => data.hasMore,
      };
    },
    commit: (ns: string, repo: string, hash: string): ArtifactsQuery<ArtifactCommit> =>
      query(artifactsQueryKeys.commit(ns, repo, hash), (signal) => client.getCommit(ns, repo, hash, { signal }), [repoTag(ns, repo)]),
    tree: (ns: string, repo: string, target: TreeTarget): ArtifactsQuery<ReadonlyArray<ArtifactTreeEntry>> =>
      query(
        artifactsQueryKeys.tree(ns, repo, target),
        (signal) => client.getTree(ns, repo, target, { signal }),
        [repoTag(ns, repo)],
        [],
        typeof target === 'string' ? undefined : forgetRefs(ns, repo)
      ),
    fileTree: (ns: string, repo: string, target: TreeTarget, limits?: Limits<FileTreeOptions>): ArtifactsQuery<ReadonlyArray<ArtifactTreeNode>> =>
      query(
        artifactsQueryKeys.fileTree(ns, repo, target, limits),
        (signal) => client.getFileTree(ns, repo, target, { ...limits, signal }),
        [repoTag(ns, repo)],
        [],
        typeof target === 'string' ? undefined : forgetRefs(ns, repo)
      ),
    filePaths: (ns: string, repo: string, target: TreeTarget = {}, limits?: Limits<FileTreeOptions>): ArtifactsQuery<ReadonlyArray<string>> =>
      query(
        artifactsQueryKeys.filePaths(ns, repo, target, limits),
        (signal) => client.listFilePaths(ns, repo, target, { ...limits, signal }),
        [repoTag(ns, repo)],
        [],
        typeof target === 'string' ? undefined : forgetRefs(ns, repo)
      ),
    /** `ref` labels the result; with `blobHash` the blob is read by hash. */
    file: (ns: string, repo: string, params: { ref: string; path: string; blobHash?: string; maxBytes?: number }): ArtifactsQuery<ArtifactFileResult> =>
      query(
        artifactsQueryKeys.file(ns, repo, params.ref, params.path, params.blobHash, params.maxBytes),
        (signal) => client.getFile(ns, repo, params, { signal }),
        [repoTag(ns, repo)],
        [],
        forgetRefs(ns, repo)
      ),
    commitDiff: (ns: string, repo: string, hash: string, limits?: Limits<DiffOptions>): ArtifactsQuery<ArtifactCommitDiff> =>
      query(
        artifactsQueryKeys.commitDiff(ns, repo, hash, limits),
        (signal) => client.getCommitDiff(ns, repo, hash, { ...limits, signal }),
        [repoTag(ns, repo)]
      ),
    compareCommits: (ns: string, repo: string, base: string, head: string, limits?: Limits<DiffOptions>): ArtifactsQuery<ArtifactCompareDiff> =>
      query(
        artifactsQueryKeys.compareCommits(ns, repo, base, head, limits),
        (signal) => client.compareCommits(ns, repo, base, head, { ...limits, signal }),
        [repoTag(ns, repo)]
      ),
    compareBranches: (ns: string, repo: string, baseRef: string, headRef: string, options?: Limits<CompareBranchesOptions>): ArtifactsQuery<ArtifactBranchCompare> =>
      query(
        artifactsQueryKeys.compareBranches(ns, repo, baseRef, headRef, options),
        (signal) => client.compareBranches(ns, repo, baseRef, headRef, { ...options, signal }),
        [repoTag(ns, repo)],
        [],
        forgetRefs(ns, repo)
      ),
    lastChanges: (ns: string, repo: string, ref: string, dirPath: string, options?: Limits<LastChangesOptions>): ArtifactsQuery<ArtifactLastChanges> =>
      query(
        artifactsQueryKeys.lastChanges(ns, repo, ref, dirPath, options?.maxCommits, options?.maxTreeReads),
        (signal) => client.lastChanges(ns, repo, ref, dirPath, { ...options, signal }),
        [repoTag(ns, repo)],
        [],
        forgetRefs(ns, repo)
      ),
    tokens: (ns: string, repo: string, params?: ListTokensParams): ArtifactsQuery<PaginatedResult<ArtifactToken>> =>
      query(
        artifactsQueryKeys.tokens(ns, repo, params),
        (signal) => client.listTokens(ns, repo, params, { signal }),
        [artifactsTags.tokens(ns, repo), repoTag(ns, repo)]
      ),
  };
}

export type ArtifactsQueries = ReturnType<typeof createArtifactsQueries>;

/** `createFromTemplate` variables. */
export interface CreateFromTemplateVariables {
  /** New repo name. */
  repo: string;
  /** What to import. Through a proxy, its host must be in the server's `allowTemplateUrl`. */
  template: ArtifactsTemplate;
  readOnly?: boolean;
}

function mutation<V, R>(
  resource: ReadonlyArray<string>,
  run: (variables: V) => Promise<R>,
  invalidates: (variables: V) => ReadonlyArray<ArtifactsTag>,
  drops?: (variables: V) => ReadonlyArray<ArtifactsTag>
): ArtifactsMutation<V, R> {
  return drops ? { resource: JSON.stringify(resource), run, invalidates, drops } : { resource: JSON.stringify(resource), run, invalidates };
}

/**
 * Every write the React hooks make, with the tags each one makes stale. A
 * write that makes a repo also hits that repo's tag, so a view that answered
 * 404 for the name reads it again, and `namespaces` for its repo count.
 */
export function createArtifactsMutations(client: ArtifactsClient) {
  const { namespaces, reposAcross, repos, repo: repoTag } = artifactsTags;
  return {
    createNamespace: (): ArtifactsMutation<CreateNamespaceParams, ArtifactNamespace> =>
      mutation(['createNamespace'], (params) => client.createNamespace(params), () => [namespaces, reposAcross]),
    /** An empty namespace only: one with repos fails with 409 10202. */
    deleteNamespace: (): ArtifactsMutation<string, void> =>
      mutation(['deleteNamespace'], (ns) => client.deleteNamespace(ns), () => [namespaces, reposAcross]),
    createRepo: (ns: string): ArtifactsMutation<CreateRepoParams, CreateRepoResult> =>
      mutation(['createRepo', ns], (params) => client.createRepo(ns, params), (params) => [repos(ns), reposAcross, namespaces, repoTag(ns, params.name)]),
    forkRepo: (ns: string, repo: string): ArtifactsMutation<ForkRepoParams, ForkRepoResult> =>
      mutation(['forkRepo', ns, repo], (params) => client.forkRepo(ns, repo, params), (params) => [repos(ns), reposAcross, namespaces, repoTag(ns, params.name)]),
    importRepo: (ns: string): ArtifactsMutation<{ repo: string } & ImportRepoParams, CreateRepoResult> =>
      mutation(['importRepo', ns], ({ repo, ...params }) => client.importRepo(ns, repo, params), ({ repo }) => [repos(ns), reposAcross, namespaces, repoTag(ns, repo)]),
    createFromTemplate: (ns: string): ArtifactsMutation<CreateFromTemplateVariables, CreateFromTemplateResult> =>
      mutation(
        ['createFromTemplate', ns],
        (vars) => client.createFromTemplate(ns, vars.repo, vars.template, { readOnly: vars.readOnly }),
        (vars) => [repos(ns), reposAcross, namespaces, repoTag(ns, vars.repo)]
      ),
    /**
     * Everything read for that repo goes too, hash-keyed diffs and trees
     * included: a new repo can reuse the name, and need not hold those objects
     * or grant access to them.
     */
    deleteRepo: (ns: string): ArtifactsMutation<string, DeleteResult> =>
      mutation(
        ['deleteRepo', ns],
        (repo) => client.deleteRepo(ns, repo),
        (repo) => [repos(ns), reposAcross, namespaces, artifactsTags.repo(ns, repo)],
        (repo) => [artifactsTags.repo(ns, repo)]
      ),
    createToken: (ns: string, repo: string): ArtifactsMutation<Omit<CreateTokenParams, 'repo'>, CreateTokenResult> =>
      mutation(['createToken', ns, repo], (params) => client.createToken(ns, { ...params, repo }), () => [artifactsTags.tokens(ns, repo)]),
    revokeToken: (ns: string, repo: string): ArtifactsMutation<string, DeleteResult> =>
      mutation(['revokeToken', ns, repo], (tokenId) => client.revokeToken(ns, repo, tokenId), () => [artifactsTags.tokens(ns, repo)]),
  };
}

export type ArtifactsMutations = ReturnType<typeof createArtifactsMutations>;
