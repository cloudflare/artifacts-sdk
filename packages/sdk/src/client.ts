import { Effect } from 'effect';
import { makeArtifactsEffectClient } from './effect/index.js';
import type { ArtifactsEffectClient, ArtifactsEngineOptions } from './effect/index.js';
import { abortErrorFor } from './errors.js';
import { assertKnownOptions, unknownOptionError } from './options.js';
import { createProxyTransport } from './transport.js';
import type { ArtifactsTransport, ProxyTransportOptions } from './transport.js';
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
  CompareBranchesOptions,
  CreateNamespaceParams,
  CreateFromTemplateResult,
  ArtifactsTemplate,
  BlobReadOptions,
  CreateRepoParams,
  CreateRepoResult,
  CreateTokenParams,
  CreateTokenResult,
  DeleteResult,
  DiffOptions,
  FileReadParams,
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
} from './types.js';

/**
 * `{ baseUrl }` talks to your `createArtifactsHandler` proxy, the way a browser
 * should. Server code passes a transport: `createBindingTransport` or
 * `createCloudflareTransport` from `@cloudflare/artifacts/server`, or the
 * mock from `@cloudflare/artifacts/mock`.
 */
export type ArtifactsClientConfig = (
  | { transport: ArtifactsTransport }
  | ({ mode?: 'proxy' } & ProxyTransportOptions)
) & {
  engine?: ArtifactsEngineOptions;
};

/** The modes that moved to `/server` transports, and what to call instead. */
const SERVER_MODES = new Map([
  ['binding', 'createBindingTransport({ namespaces })'],
  ['cloudflare', 'createCloudflareTransport({ accountId, apiToken })'],
]);

/**
 * Runs an SDK call. A cancelled one rejects with an `AbortError`, as `fetch`
 * does. `options` is the call's `{ signal }`; any other key there fails with a 400.
 */
async function run<A, E>(
  effect: Effect.Effect<A, E>,
  options: { signal?: AbortSignal } | undefined,
  what: string
): Promise<A> {
  const wrongKey = unknownOptionError(`${what} options`, options, ['signal']);
  if (wrongKey) {
    throw wrongKey;
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    throw abortErrorFor(signal);
  }
  try {
    return await Effect.runPromise(effect, signal ? { signal } : undefined);
  } catch (error: unknown) {
    if (signal?.aborted) {
      throw abortErrorFor(signal);
    }
    throw error;
  }
}

/** A call's limits and its `signal`, apart: the engine checks the limits' keys. */
function splitSignal<T extends { signal?: AbortSignal }>(options: T | undefined): [Omit<T, 'signal'> | undefined, { signal?: AbortSignal }] {
  if (!options) {
    return [undefined, {}];
  }
  const { signal, ...limits } = options;
  return [limits, { signal }];
}

/** An `ArtifactsClient` method with its `namespace` and `repo` arguments already given. */
type InRepo<Method> = Method extends (namespace: string, repo: string, ...rest: infer Args) => infer Result
  ? (...rest: Args) => Result
  : never;

type SnapshotReadOptions = { signal?: AbortSignal; maxBytes?: number };

/** Read-only view of one immutable commit. Reopen the snapshot to see newer pushes. */
export interface RepoSnapshot {
  readonly hash: string;
  readonly listFilePaths: (options?: FileTreeOptions & { signal?: AbortSignal }) => Promise<ReadonlyArray<string>>;
  readonly getFile: (path: string, options?: SnapshotReadOptions) => Promise<ArtifactFileResult>;
  readonly getRawFile: (path: string, options?: SnapshotReadOptions) => ReturnType<ArtifactsClient['getRawFile']>;
  readonly getRawFileUrl: (path: string) => string | null;
  readonly listCommits: (params?: Omit<ListCommitsParams, 'ref'>, options?: { signal?: AbortSignal }) => Promise<PaginatedResult<ArtifactCommit>>;
}

/** One repo's calls, from `client.repo(namespace, name)`: each is the client method of the same name without `namespace` and `repo`. */
export interface RepoHandle {
  readonly namespace: string;
  readonly name: string;
  snapshot: InRepo<ArtifactsClient['snapshot']>;
  get: InRepo<ArtifactsClient['getRepo']>;
  delete: InRepo<ArtifactsClient['deleteRepo']>;
  fork: InRepo<ArtifactsClient['forkRepo']>;
  /** Branches, tags and the real default branch (SDK `/_sdk/refs` route). */
  refs: InRepo<ArtifactsClient['listRefs']>;
  /** One page, newest first: `{ items, hasMore }`. Page with `offset`. */
  commits: InRepo<ArtifactsClient['listCommits']>;
  commit: InRepo<ArtifactsClient['getCommit']>;
  tree: InRepo<ArtifactsClient['getTree']>;
  fileTree: InRepo<ArtifactsClient['getFileTree']>;
  filePaths: InRepo<ArtifactsClient['listFilePaths']>;
  file: InRepo<ArtifactsClient['getFile']>;
  raw: InRepo<ArtifactsClient['getRawFile']>;
  rawUrl: InRepo<ArtifactsClient['getRawFileUrl']>;
  fileText: InRepo<ArtifactsClient['getFileText']>;
  blob: InRepo<ArtifactsClient['getBlob']>;
  blobBytes: InRepo<ArtifactsClient['getBlobBytes']>;
  import: InRepo<ArtifactsClient['importRepo']>;
  createFromTemplate: InRepo<ArtifactsClient['createFromTemplate']>;
  commitDiff: InRepo<ArtifactsClient['getCommitDiff']>;
  compareCommits: InRepo<ArtifactsClient['compareCommits']>;
  /** Last commit per entry of `dirPath`, within `maxCommits` and `maxTreeReads`. One request per commit and folder read: best in a Worker on a binding. */
  lastChanges: InRepo<ArtifactsClient['lastChanges']>;
  /** Pull-request compare: merge base, commits only on head, diff from the merge base. */
  compareBranches: InRepo<ArtifactsClient['compareBranches']>;
  readonly tokens: {
    /** One page, newest first: `{ items, hasMore, totalCount }`. Page with `page` and `perPage` (at most 100). */
    list: InRepo<ArtifactsClient['listTokens']>;
    create(
      params: Omit<CreateTokenParams, 'repo'>,
      options?: { signal?: AbortSignal }
    ): Promise<CreateTokenResult>;
    revoke: InRepo<ArtifactsClient['revokeToken']>;
  };
}

export class ArtifactsClient {
  /** Underlying Effect v4 engine for callers who want to compose Effects directly. */
  readonly effect: ArtifactsEffectClient;
  private readonly transport: ArtifactsTransport;

  constructor(transport: ArtifactsTransport, engineOptions?: ArtifactsEngineOptions) {
    this.transport = transport;
    this.effect = makeArtifactsEffectClient(transport, engineOptions);
  }

  /**
   * Returns a lightweight scoped handle for a single repository so you don't
   * repeat `(namespace, repo)` across calls.
   */
  repo(namespace: string, name: string): RepoHandle {
    return {
      namespace,
      name,
      snapshot: (ref, options) => this.snapshot(namespace, name, ref, options),
      get: (options) => this.getRepo(namespace, name, options),
      delete: (options) => this.deleteRepo(namespace, name, options),
      fork: (params, options) => this.forkRepo(namespace, name, params, options),
      refs: (options) => this.listRefs(namespace, name, options),
      commits: (params, options) => this.listCommits(namespace, name, params, options),
      commit: (hash, options) => this.getCommit(namespace, name, hash, options),
      tree: (target, options) => this.getTree(namespace, name, target, options),
      fileTree: (target, options) => this.getFileTree(namespace, name, target, options),
      filePaths: (target, options) => this.listFilePaths(namespace, name, target, options),
      file: (params, options) => this.getFile(namespace, name, params, options),
      raw: (params, options) => this.getRawFile(namespace, name, params, options),
      rawUrl: (params) => this.getRawFileUrl(namespace, name, params),
      fileText: (params, options) => this.getFileText(namespace, name, params, options),
      blob: (blobHash, options) => this.getBlob(namespace, name, blobHash, options),
      blobBytes: (blobHash, options) => this.getBlobBytes(namespace, name, blobHash, options),
      import: (params, options) => this.importRepo(namespace, name, params, options),
      createFromTemplate: (template, options) => this.createFromTemplate(namespace, name, template, options),
      commitDiff: (commitHash, options) => this.getCommitDiff(namespace, name, commitHash, options),
      compareCommits: (baseHash, headHash, options) =>
        this.compareCommits(namespace, name, baseHash, headHash, options),
      lastChanges: (ref, dirPath, options) => this.lastChanges(namespace, name, ref, dirPath, options),
      compareBranches: (baseRef, headRef, options) =>
        this.compareBranches(namespace, name, baseRef, headRef, options),
      tokens: {
        list: (params, options) => this.listTokens(namespace, name, params, options),
        create: (params, options) =>
          this.createToken(namespace, { ...params, repo: name }, options),
        revoke: (tokenId, options) => this.revokeToken(namespace, name, tokenId, options),
      },
    };
  }

  /** Resolve the current tip once. Later reads never follow a moving branch. */
  async snapshot(namespace: string, repo: string, ref?: string, options?: { signal?: AbortSignal }): Promise<RepoSnapshot> {
    const view = await run(this.effect.snapshot(namespace, repo, ref), options, 'snapshot');
    return Object.freeze<RepoSnapshot>({
      hash: view.hash,
      listFilePaths: (opts) => {
        const [limits, call] = splitSignal(opts);
        return run(view.listFilePaths(limits), call, 'snapshot.listFilePaths');
      },
      getFile: (path, opts) => {
        const [limits, call] = splitSignal(opts);
        return run(view.getFile(path, limits), call, 'snapshot.getFile');
      },
      getRawFile: (path, opts) => {
        const [limits, call] = splitSignal(opts);
        return run(view.getRawFile(path, limits), call, 'snapshot.getRawFile');
      },
      getRawFileUrl: view.getRawFileUrl,
      listCommits: (params, opts) => run(view.listCommits(params), opts, 'snapshot.listCommits'),
    });
  }

  /** Empties the commit, tree, blob and ref cache; reads already in flight don't refill it. Call it (or `setSession`) when one client serves another user. */
  clearObjectCache(): void {
    this.effect.clearObjectCache();
  }

  /**
   * Drops the ref list this client keeps for one repo, so the next branch or
   * `HEAD` read reads the refs again. Call it after a push; the store's
   * queries call it when the repo is refreshed.
   */
  forgetRefs(namespace: string, repo: string): void {
    this.effect.forgetRefs(namespace, repo);
  }

  /** `undefined` until the first `setSession`. */
  private cacheSession: string | number | null | undefined;

  /**
   * Says whom the caches are for, such as the signed-in user's id. The first
   * call, and a value that differs from the last call's, empties them as
   * `clearObjectCache` does, and makes the transport forget the last user's
   * credentials (`resetSession`: `createTokenTransport` loads a new token with
   * `getToken`); the same value keeps both. `ArtifactsProvider` calls it with
   * its `sessionKey`.
   */
  setSession(sessionKey: string | number | null): void {
    if (this.cacheSession !== sessionKey) {
      this.cacheSession = sessionKey;
      this.clearObjectCache();
      this.transport.resetSession?.();
    }
  }

  /** One page of namespaces: `{ items, cursor, hasMore }`. For the next page pass `cursor` from this one. */
  listNamespaces(
    params?: ListNamespacesParams,
    options?: { signal?: AbortSignal }
  ): Promise<PaginatedResult<ArtifactNamespace>> {
    return run(this.effect.listNamespaces(params), options, 'listNamespaces');
  }

  /** Creates a namespace. Fails with 409 when it exists. */
  createNamespace(
    params: CreateNamespaceParams,
    options?: { signal?: AbortSignal }
  ): Promise<ArtifactNamespace> {
    return run(this.effect.createNamespace(params), options, 'createNamespace');
  }

  /** One namespace, with its repo count. 404 when it does not exist. */
  getNamespace(
    namespace: string,
    options?: { signal?: AbortSignal }
  ): Promise<ArtifactNamespace> {
    return run(this.effect.getNamespace(namespace), options, 'getNamespace');
  }

  /** Deletes an empty namespace; one that still has repos fails with 409 10202. Resolves with nothing. */
  deleteNamespace(namespace: string, options?: { signal?: AbortSignal }): Promise<void> {
    return run(this.effect.deleteNamespace(namespace), options, 'deleteNamespace');
  }

  /** One page of repos in `namespace`: `{ items, cursor, hasMore }`. For the next page pass `cursor` from this one. On a binding, search or sort reads the whole namespace (at most 5,000 repos). */
  listRepos(
    namespace: string,
    params?: ListReposParams,
    options?: { signal?: AbortSignal }
  ): Promise<PaginatedResult<ArtifactRepo>> {
    return run(this.effect.listRepos(namespace, params), options, 'listRepos');
  }

  /**
   * One page of repos from several namespaces, or `'all'`, in one order, each
   * with its `namespace`: `{ items, hasMore, cursor, namespaces, errors }`. A
   * namespace that fails is named in `errors`; the call rejects only when every
   * one fails. One request per namespace per page, `concurrency` at a time, at
   * most `maxNamespaces` (20, else 413). Page with `cursor`: a cursor that
   * names a namespace outside `scope` is a 400, so a server can take one from
   * its caller. `'all'` is every namespace the client's credentials can see;
   * for one user's namespaces on a server, pass them as the scope.
   */
  listReposAcross(
    scope: NamespaceScope,
    params?: ListReposAcrossParams,
    options?: { signal?: AbortSignal }
  ): Promise<ReposAcrossPage> {
    return run(this.effect.listReposAcross(scope, params), options, 'listReposAcross');
  }

  /** Creates an empty repo. Through `createArtifactsHandler` the result has no `token` unless the handler sets `returnRepoTokens`. */
  createRepo(
    namespace: string,
    params: CreateRepoParams,
    options?: { signal?: AbortSignal }
  ): Promise<CreateRepoResult> {
    return run(this.effect.createRepo(namespace, params), options, 'createRepo');
  }

  /** Repo metadata. Its `default_branch` can be wrong after an import: use `listRefs().defaultBranch` to open the repo. */
  getRepo(
    namespace: string,
    repo: string,
    options?: { signal?: AbortSignal }
  ): Promise<ArtifactRepo> {
    return run(this.effect.getRepo(namespace, repo), options, 'getRepo');
  }

  /** Deletes a repo. The name can be reused, so the hooks forget everything read from it. */
  deleteRepo(
    namespace: string,
    repo: string,
    options?: { signal?: AbortSignal }
  ): Promise<DeleteResult> {
    return run(this.effect.deleteRepo(namespace, repo), options, 'deleteRepo');
  }

  /** Copies a repo, with its history, into `params.name` in the same namespace. To copy across namespaces, use `importRepo` or `createFromTemplate`. */
  forkRepo(
    namespace: string,
    repo: string,
    params: ForkRepoParams,
    options?: { signal?: AbortSignal }
  ): Promise<ForkRepoResult> {
    return run(this.effect.forkRepo(namespace, repo, params), options, 'forkRepo');
  }

  /** Imports a public git remote into a new repo `repo`. Blocks until the copy is done. Off through the proxy; use `createFromTemplate` from a browser. */
  importRepo(
    namespace: string,
    repo: string,
    params: ImportRepoParams,
    options?: { signal?: AbortSignal }
  ): Promise<CreateRepoResult> {
    return run(this.effect.importRepo(namespace, repo, params), options, 'importRepo');
  }

  /** Branches, tags and the real default branch (from git `HEAD`). On a binding or REST it pages Artifacts' ref list, with no token. Where Artifacts has none (the local simulator), it reads git `info/refs` with a 60 s read token, reused per repo while it lasts; the token never leaves the server (a proxy client gets only the refs). */
  listRefs(namespace: string, repo: string, options?: { signal?: AbortSignal }): Promise<ArtifactRefs> {
    return run(this.effect.listRefs(namespace, repo), options, 'listRefs');
  }

  /** One page of history, newest first: `{ items, hasMore }`. Omit `ref` (or pass `HEAD`) for the real default branch; `limit` is 1 to 1,000 (default 50), page with `offset`. An unknown branch gives an empty page, as in the API. */
  listCommits(
    namespace: string,
    repo: string,
    params?: ListCommitsParams,
    options?: { signal?: AbortSignal }
  ): Promise<PaginatedResult<ArtifactCommit>> {
    return run(this.effect.listCommits(namespace, repo, params), options, 'listCommits');
  }

  /** One commit by hash: supply all 40 hex characters. A branch fails with 400. Cached, since a hash never changes. */
  getCommit(
    namespace: string,
    repo: string,
    hash: string,
    options?: { signal?: AbortSignal }
  ): Promise<ArtifactCommit> {
    return run(this.effect.getCommit(namespace, repo, hash), options, 'getCommit');
  }

  /** The entries of one folder, by tree hash or `{ ref, path? }` (`ref` `''`/`'HEAD'` = default branch, `path` `''` = root). Cached. */
  getTree(
    namespace: string,
    repo: string,
    target: TreeTarget,
    options?: { signal?: AbortSignal }
  ): Promise<ReadonlyArray<ArtifactTreeEntry>> {
    return run(this.effect.getTree(namespace, repo, target), options, 'getTree');
  }

  /** A file's bytes by blob hash. Cached up to `engine.blobCacheBytes`; returns a fresh copy each call. Pass `maxBytes` to refuse (413) a bigger blob without reading it whole. */
  getBlobBytes(
    namespace: string,
    repo: string,
    blobHash: string,
    options?: BlobReadOptions & { signal?: AbortSignal }
  ): Promise<Uint8Array> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.getBlobBytes(namespace, repo, blobHash, limits), call, 'getBlobBytes');
  }

  /** A file by blob hash, with its bytes (a fresh copy each call), its text (UTF-8) and whether it looks binary. */
  getBlob(
    namespace: string,
    repo: string,
    blobHash: string,
    options?: BlobReadOptions & { signal?: AbortSignal }
  ): Promise<{ readonly bytes: Uint8Array; readonly text: string; readonly isBinary: boolean }> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.getBlob(namespace, repo, blobHash, limits), call, 'getBlob');
  }

  /** A file's text at `ref` and `path`. Throws for a missing file; use `getFile` to know whether it is binary. */
  getFileText(
    namespace: string,
    repo: string,
    params: FileReadParams,
    options?: { signal?: AbortSignal }
  ): Promise<string> {
    return run(this.effect.getFileText(namespace, repo, params), options, 'getFileText');
  }

  /** A file's bytes (a fresh copy each call) at `ref` and `path`, with the `Content-Type` Artifacts sent. For images and downloads. */
  getRawFile(
    namespace: string,
    repo: string,
    params: FileReadParams,
    options?: { signal?: AbortSignal }
  ): Promise<{ readonly bytes: Uint8Array; readonly contentType: string | null }> {
    return run(this.effect.getRawFile(namespace, repo, params), options, 'getRawFile');
  }

  /**
   * A raw file URL or `null` on transports without one. For HEAD or a
   * qualified ref, use `(await repo.snapshot(ref)).getRawFileUrl(path)`.
   * This synchronous method requires an unexpired, opted-in ref cache
   * to resolve those names.
   */
  getRawFileUrl(
    namespace: string,
    repo: string,
    params: { ref: string; path: string }
  ): string | null {
    return this.effect.getRawFileUrl(namespace, repo, params);
  }

  /** One page of a repo's tokens, newest first: `{ items, hasMore, totalCount }`. Page with `page` and `perPage` (at most 100). Never includes the plaintext. */
  listTokens(
    namespace: string,
    repo: string,
    params?: ListTokensParams,
    options?: { signal?: AbortSignal }
  ): Promise<PaginatedResult<ArtifactToken>> {
    return run(this.effect.listTokens(namespace, repo, params), options, 'listTokens');
  }

  /** Mints a git token for `params.repo`. `scope` is required; `ttlSeconds` defaults to 3600, and more than 30 days needs `allowLongTtl`. The plaintext comes back only here. */
  createToken(
    namespace: string,
    params: CreateTokenParams,
    options?: { signal?: AbortSignal }
  ): Promise<CreateTokenResult> {
    return run(this.effect.createToken(namespace, params), options, 'createToken');
  }

  /** Tokens are revoked per repo: a Workers binding can only revoke a token through its own repo. */
  revokeToken(
    namespace: string,
    repo: string,
    tokenId: string,
    options?: { signal?: AbortSignal }
  ): Promise<DeleteResult> {
    return run(this.effect.revokeToken(namespace, repo, tokenId), options, 'revokeToken');
  }

  /** A file at `ref` and `path`: `file` (a File-like object with `name` and `contents`), `isBinary`, `size` and `lineCount`. Pass `blobHash` from the tree to skip the path lookup. */
  getFile(
    namespace: string,
    repo: string,
    params: FileReadParams & { blobHash?: string },
    options?: { signal?: AbortSignal }
  ): Promise<ArtifactFileResult> {
    return run(this.effect.getFile(namespace, repo, params), options, 'getFile');
  }

  /** Every file under a tree (by tree hash or `{ ref, path? }`), read up front with a budget (`maxDepth`, `maxEntries`, `maxTreeReads`). For a file browser on a big repo, read one folder at a time with `getTree`. */
  getFileTree(
    namespace: string,
    repo: string,
    target: TreeTarget,
    options?: FileTreeOptions & { signal?: AbortSignal }
  ): Promise<ReadonlyArray<ArtifactTreeNode>> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.getFileTree(namespace, repo, target, limits), call, 'getFileTree');
  }

  /**
   * All file paths under a ref (or `{ ref, path? }`, or a tree hash), under
   * `FileTreeOptions` limits (`maxDepth`, `maxEntries`, `maxTreeReads`, else
   * 413, never a partial list). Through a proxy it is one request: the
   * handler lists the tree (see `createArtifactsHandler`); a handler without
   * that route makes this client walk it, one request per folder. On a
   * binding or REST it pages Artifacts' tree listing here, 1,000 entries a
   * read, for a `{ ref, path? }`; for a tree hash, on the mock, and where
   * Artifacts has no listing (the local simulator) it walks one folder a
   * read. Either way each tree's list is kept, so the next call for that
   * tree reads nothing.
   */
  listFilePaths(
    namespace: string,
    repo: string,
    target?: TreeTarget,
    options?: FileTreeOptions & { signal?: AbortSignal }
  ): Promise<ReadonlyArray<string>> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.listFilePaths(namespace, repo, target, limits), call, 'listFilePaths');
  }

  /** What one commit changed, against its first parent, with a unified patch and both sides' contents for each file. On a shallow import's oldest commit `parentMissing` is true and every file shows as added. */
  getCommitDiff(
    namespace: string,
    repo: string,
    commitHash: string,
    options?: DiffOptions & { signal?: AbortSignal }
  ): Promise<ArtifactCommitDiff> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.getCommitDiff(namespace, repo, commitHash, limits), call, 'getCommitDiff');
  }

  /** Diff between two full commit hashes (a branch name fails with 400), tip against tip. For a pull request use `compareBranches`, which diffs from the merge base. */
  compareCommits(
    namespace: string,
    repo: string,
    baseHash: string,
    headHash: string,
    options?: DiffOptions & { signal?: AbortSignal }
  ): Promise<ArtifactCompareDiff> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.compareCommits(namespace, repo, baseHash, headHash, limits), call, 'compareCommits');
  }

  /**
   * For a "last commit" column: the newest commit that changed each entry of
   * `dirPath`, walking first parents from `ref`. Entries not reached within
   * `maxCommits` or `maxTreeReads` stay in `pending`. A ref with no commits or
   * a missing folder is a 404, a file path a 400. One request per commit and
   * folder read: best in a Worker on a binding.
   */
  lastChanges(
    namespace: string,
    repo: string,
    ref: string,
    dirPath: string,
    options?: LastChangesOptions & { signal?: AbortSignal }
  ): Promise<ArtifactLastChanges> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.lastChanges(namespace, repo, ref, dirPath, limits), call, 'lastChanges');
  }

  /**
   * A pull-request compare: finds the merge base of two refs (branch, tag or
   * hash), lists the commits only on `headRef`, and diffs the merge base
   * against the head tip. 422 when they share no commit, or when finding the
   * merge base needs more than `maxCommits` commits.
   */
  compareBranches(
    namespace: string,
    repo: string,
    baseRef: string,
    headRef: string,
    options?: CompareBranchesOptions & { signal?: AbortSignal }
  ): Promise<ArtifactBranchCompare> {
    const [limits, call] = splitSignal(options);
    return run(this.effect.compareBranches(namespace, repo, baseRef, headRef, limits), call, 'compareBranches');
  }

  /**
   * Creates `repo` in `namespace` by importing `template` (`{ url, branch?, depth? }`),
   * and returns it with its real default branch. Resolves when the import is
   * done (seconds to minutes). Through a proxy, the server must allow the
   * URL's host with `allowTemplateUrl`.
   */
  createFromTemplate(
    namespace: string,
    repo: string,
    template: ArtifactsTemplate,
    options?: { readOnly?: boolean; signal?: AbortSignal }
  ): Promise<CreateFromTemplateResult> {
    const wrongKey =
      // The template is the app's own data (often with an id and a name): only url, branch and depth are read.
      unknownOptionError('createFromTemplate template', template, ['url', 'branch', 'depth'], { dataObject: true }) ??
      unknownOptionError('createFromTemplate options', options, ['readOnly', 'signal']);
    if (wrongKey) {
      return Promise.reject(wrongKey);
    }
    return run(
      this.effect.createFromTemplate(namespace, repo, {
        url: template.url,
        branch: template.branch,
        depth: template.depth,
        readOnly: options?.readOnly,
      }),
      { signal: options?.signal },
      'createFromTemplate'
    );
  }
}

/**
 * Creates the Promise client: `{ baseUrl }` in a browser (your
 * `createArtifactsHandler` proxy; with no config, `/api/artifacts` on the
 * page's origin), `{ transport }` on a server, with a binding
 * or API-token transport from `@cloudflare/artifacts/server`. Those live
 * there so browser code cannot reach them and browser bundles leave them out.
 */
export function createArtifactsClient(config: ArtifactsClientConfig = {}): ArtifactsClient {
  if ('transport' in config) {
    assertKnownOptions('createArtifactsClient', config, ['transport', 'engine']);
    return new ArtifactsClient(config.transport, config.engine);
  }
  const mode: unknown = config.mode;
  const serverOnly = typeof mode === 'string' ? SERVER_MODES.get(mode) : undefined;
  if (serverOnly) {
    throw new TypeError(
      `createArtifactsClient: mode '${String(mode)}' is server only. Import ${serverOnly.split('(')[0]} from '@cloudflare/artifacts/server' and pass createArtifactsClient({ transport: ${serverOnly} }).`
    );
  }
  if (mode !== undefined && mode !== 'proxy') {
    throw new TypeError(`createArtifactsClient: unknown mode \`${String(mode)}\`; pass { baseUrl } or { transport }`);
  }
  const { mode: _mode, engine, ...proxy } = config;
  return new ArtifactsClient(createProxyTransport(proxy), engine);
}
