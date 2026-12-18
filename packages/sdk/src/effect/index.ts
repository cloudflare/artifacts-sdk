import { Context, Duration, Effect, Layer, Semaphore } from 'effect';
import { blobText, sortTreeEntries } from '../diff.js';
import { ArtifactsError, ArtifactsRefNotFoundError, createArtifactsError, overBudget, overMaxBytes, toArtifactsError } from '../errors.js';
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
  assertKnownOptions,
  unknownOptionError,
} from '../options.js';
import { NAMESPACE_NAME_RE, artifactsPath, unsafeRequestError } from '../paths.js';
import { SDK_PATHS_RESOURCE, filePathsQuery } from '../file-paths-route.js';
import { SDK_FROM_TEMPLATE_RESOURCE, SDK_REFS_ACTION, TEMPLATE_NEEDS_ALLOW_LIST } from '../refs.js';
import { LIST_SCAN_MAX_REPOS, normalizeSearchTerm } from '../repo-search.js';
import { DEFAULT_NAMESPACE, UNKNOWN_PROXY_ROUTE } from '../routes.js';
import { readStreamCapped } from '../streams.js';
import { allowTemplateUrlProblem, parseArtifactsTemplate } from '../templates.js';
import { createProxyTransport, readCreatedToken } from '../transport.js';
import { treeListingOf } from '../tree-listing.js';
import type { ArtifactsTransport, ProxyTransportOptions, TransportRequest, TransportResponse } from '../transport.js';
import type {
  ArtifactBranchCompare,
  ArtifactCommit,
  ArtifactCommitWire,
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
  TreeTarget,
  CompareBranchesOptions,
  CreateNamespaceParams,
  AllowTemplateUrlOptions,
  BlobReadOptions,
  CreateFromTemplateParams,
  CreateFromTemplateResult,
  CreateRepoParams,
  CreateRepoResult,
  CreateTokenParams,
  CreateTokenResult,
  CreateTokenResultWire,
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
  NamespaceScope,
  RepoSortField,
  ReposAcrossPage,
  ArtifactRepoListItem,
  ListTokensParams,
  PaginatedResult,
} from '../types.js';
import { makeObjectCache } from './object-cache.js';
import type { FilePathList, ObjectCacheWriter, ObjectKind, ObjectOf } from './object-cache.js';
import { makeRefResolver } from './ref-resolver.js';
import { diffTrees } from './tree-diff.js';
import type { DiffReader } from './tree-diff.js';

/**
 * Effect v4 service key for the underlying Artifacts HTTP/Binding/Mock transport.
 */
export class ArtifactsTransportService extends Context.Service<
  ArtifactsTransportService,
  ArtifactsTransport
>()('@cloudflare/artifacts/Transport') {}

export interface ArtifactsEngineOptions {
  /**
   * Max concurrent sub-requests for recursive tree walks & diff blob fetches.
   * Defaults to 8. Every engine number is a whole number (at least 1 here, at
   * least 0 for the rest); anything else throws a `TypeError` when the client is made.
   */
  concurrency?: number;
  /**
   * Max retries of a GET after 429/502/503/504. Defaults to 2. Each retry waits
   * `Retry-After` when sent (a wait over 10 s fails at once), else a random
   * 0–300 ms, then 0–600 ms, so parallel reads don't retry in lockstep.
   */
  maxRetries?: number;
  /** Max cached immutable commits. Defaults to 500. */
  commitCacheSize?: number;
  /** Max cached immutable trees. Defaults to 1000. */
  treeCacheSize?: number;
  /**
   * Max tree entries across cached trees. Defaults to 200,000. A tree can hold
   * many entries, so the tree count alone does not bound memory.
   */
  treeCacheEntries?: number;
  /** Max bytes of commit messages across cached commits, roughly. Defaults to 8 MiB. */
  commitCacheBytes?: number;
  /** Max cached immutable blobs. Defaults to 1000: both sides of a default diff's 300 files fit. */
  blobCacheSize?: number;
  /**
   * Max bytes across cached blobs. Defaults to 32 MiB. A blob over the cap on
   * its own is not cached. Files can be up to 32 MiB each, so the item count
   * alone does not bound memory.
   */
  blobCacheBytes?: number;
  /**
   * Hosts this client may import templates from. Set it only on a trusted side
   * (a Worker, a job, or the mock): with it, `createFromTemplate` imports
   * directly. Without it, `createFromTemplate` calls the SDK route of a
   * `createArtifactsHandler({ allowTemplateUrl })` proxy, and on a binding,
   * API-token or mock client (no proxy) fails at once with a 400 that says so.
   * Without at least one host in `hosts` the client throws a `TypeError` when made.
   */
  allowTemplateUrl?: AllowTemplateUrlOptions;
  /**
   * How long a read waits on a repo that is still being imported or forked
   * (409 10302 or 10303, `Retry-After: 5`), and how long `createFromTemplate`
   * waits for its new repo to appear. Defaults to 120 s; 0 fails at once.
   * A read asks again at most once a second and at most 60 times.
   */
  importWaitMs?: number;
}

function countLines(contents: string): number {
  if (!contents) {return 0;}
  let count = 1;
  for (let i = 0; i < contents.length; i++) {
    if (contents.charCodeAt(i) === 10) {count++;}
  }
  return contents.endsWith('\n') ? count - 1 : count;
}

function epochSecondsToIso(value: unknown, field: string, hash: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ArtifactsError(`Artifacts API sent an invalid ${field} for commit ${hash}`, { status: 0 });
  }
  return new Date(value * 1000).toISOString();
}

/** The one place commit timestamps cross from the wire into SDK types. */
function decodeCommit(wire: ArtifactCommitWire): ArtifactCommit {
  return {
    ...wire,
    authoredAt: epochSecondsToIso(wire.authoredAt, 'authoredAt', wire.hash),
    committedAt: epochSecondsToIso(wire.committedAt, 'committedAt', wire.hash),
  };
}

function decodeCommits(wire: ReadonlyArray<ArtifactCommitWire>): Effect.Effect<Array<ArtifactCommit>, ArtifactsError> {
  return Effect.try({ try: () => wire.map(decodeCommit), catch: toArtifactsError });
}

/**
 * List routes switch to cursor paging only when `limit` is sent, so the SDK
 * always sends one. The API also returns a cursor for a full last page, so a
 * page is only "more" when it is full; the page after may then be empty.
 */
const DEFAULT_PAGE_SIZE = 50;
/** REST's token list: 30 per page by default, at most 100. */
const TOKENS_PAGE_SIZE = 30;
const TOKENS_MAX_PAGE_SIZE = 100;
const LOG_MAX_LIMIT = 1000;

const DEFAULT_TREE_MAX_DEPTH = 64;
const DEFAULT_TREE_MAX_ENTRIES = 50_000;
const DEFAULT_TREE_MAX_TREE_READS = 1000;
const DEFAULT_LAST_CHANGES_MAX_TREE_READS = 1000;
const FULL_HASH_RE = /^[0-9a-f]{40}$/i;

/** Splits a folder path into clean segments (`''`, `'.'`, `'/'` and `'./src/'` all normalize cleanly). */
function normalizeDirSegments(dirPath: string | undefined): Array<string> {
  return (dirPath ?? '').split('/').filter((segment) => segment !== '' && segment !== '.');
}

/** Flattens a walked file tree into file paths (blobs, executables, symlinks; skips folders and submodules). */
function collectFilePaths(nodes: ReadonlyArray<ArtifactTreeNode>): Array<string> {
  const out: Array<string> = [];
  const visit = (list: ReadonlyArray<ArtifactTreeNode>) => {
    for (const node of list) {
      if (node.type === 'tree') {
        if (node.children) {
          visit(node.children);
        }
      } else if (node.type !== 'gitlink') {
        out.push(node.path);
      }
    }
  };
  visit(nodes);
  return out;
}

const DEFAULT_MERGE_BASE_MAX_COMMITS = 1000;
const MERGE_BASE_LOG_PAGE = 100;

/** One hour: a token outlives any later change to who may use the repo. */
const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const LONG_TOKEN_TTL_SECONDS = 30 * 86_400;
const MAX_TOKEN_TTL_SECONDS = 31_536_000;

const DEFAULT_IMPORT_WAIT_MS = 120_000;
/** What Artifacts sends while a repo imports (`Retry-After: 5`, docs/artifacts-api.md Import). */
const DEFAULT_RETRY_AFTER_SECONDS = 5;
/** The longest `Retry-After` a GET retry waits; longer fails at once with `retryAfterSeconds`. */
const MAX_RETRY_AFTER_SECONDS = 10;
/** A busy repo is asked again no sooner than this, even on `Retry-After: 0`. */
const MIN_BUSY_WAIT_MS = 1000;
/** Busy answers one read waits out before it fails, whatever `importWaitMs` allows. */
const MAX_BUSY_WAITS = 60;

const DEFAULT_LAST_CHANGES_MAX_COMMITS = 100;
/** `lastChanges` reads history in windows of 4, 8, 16, 32, then 40 commits: most entries resolve in the first. */
const LAST_CHANGES_FIRST_WINDOW = 4;
const LAST_CHANGES_WINDOW = 40;

/**
 * Up to `cap + 1` bytes of a blob. A stream is read only that far, so a huge
 * blob is never buffered whole; `bytes` is `null` when it is over the cap.
 */
async function readCapped(
  data: Uint8Array | ReadableStream<Uint8Array>,
  cap: number,
  contentLength: number | undefined,
  signal: AbortSignal
): Promise<{ bytes: Uint8Array | null; read: number }> {
  if (ArrayBuffer.isView(data)) {
    return { bytes: data.byteLength > cap ? null : data, read: data.byteLength };
  }
  if (contentLength !== undefined && contentLength > cap) {
    await data.cancel().catch(() => undefined);
    return { bytes: null, read: 0 };
  }
  return readStreamCapped(data, cap, signal);
}

/**
 * Oldest first by ancestry: a commit comes after every parent in the list,
 * whatever the clocks say. Among commits that could come next, the older
 * commit time goes first, then the lower hash.
 */
function oldestFirst(commits: ReadonlyArray<ArtifactCommit>): Array<ArtifactCommit> {
  const listed = new Map(commits.map((commit) => [commit.hash, commit]));
  const parentsLeft = new Map<string, number>();
  const children = new Map<string, Array<ArtifactCommit>>();
  for (const commit of commits) {
    const parents = new Set(commit.parents.filter((parent) => listed.has(parent)));
    parentsLeft.set(commit.hash, parents.size);
    for (const parent of parents) {
      children.set(parent, [...(children.get(parent) ?? []), commit]);
    }
  }
  const ready = commits.filter((commit) => parentsLeft.get(commit.hash) === 0);
  const sorted: Array<ArtifactCommit> = [];
  while (ready.length > 0) {
    const at = ready.reduce((best, commit, index) => {
      const other = ready[best] ?? commit;
      return (commit.committedAt === other.committedAt ? commit.hash < other.hash : commit.committedAt < other.committedAt) ? index : best;
    }, 0);
    const [next] = ready.splice(at, 1);
    if (!next) {
      break;
    }
    sorted.push(next);
    for (const child of children.get(next.hash) ?? []) {
      const left = (parentsLeft.get(child.hash) ?? 1) - 1;
      parentsLeft.set(child.hash, left);
      if (left === 0) {
        ready.push(child);
      }
    }
  }
  return sorted;
}

function remoteKey(url: string): string {
  // Git paths can be case sensitive. Only URL hosts are case insensitive.
  return url.replace(/^(https?:\/\/[^/]+)/i, (host) => host.toLowerCase()).replace(/\/$/, '').replace(/\.git$/, '');
}

/** Whether a repo's `source` (`git:<url>.git`) is an import of `url`. */
function isImportOf(source: string | null, url: string): boolean {
  return source !== null && source.startsWith('git:') && remoteKey(source.slice(4)) === remoteKey(url);
}

/** Entry name -> `type:mode:hash`, to see which entries of a directory changed between commits, a mode change too. */
function namesOf(entries: ReadonlyArray<ArtifactTreeEntry>): Map<string, string> {
  return new Map(entries.map((entry) => [entry.name, `${entry.type}:${entry.mode}:${entry.hash}`]));
}

function toPage<T>(res: TransportResponse<Array<T>>, limit: number): PaginatedResult<T> {
  const items = res.data ?? [];
  const cursor = res.resultInfo?.cursor;
  // REST sends no `has_more`: a full page (`count`) with a cursor may have more. A proxy's `filterRepos` sends `has_more`.
  const sent = res.resultInfo?.count ?? items.length;
  const hasMore =
    res.resultInfo?.has_more !== undefined
      ? Boolean(res.resultInfo.has_more && cursor)
      : Boolean(cursor) && sent >= limit;
  return {
    items,
    cursor: hasMore ? cursor : undefined,
    hasMore,
    totalCount: res.resultInfo?.total_count,
  };
}

/** REST's repo list takes at most 200 per page. */
const REPOS_MAX_PAGE_SIZE = 200;
const DEFAULT_MAX_NAMESPACES = 20;
/** Empty pages in a row one `listReposAcross` call reads from a namespace before it ends the page early. */
const MAX_EMPTY_REPO_PAGES = 5;
/** `'all'` reads the namespace list 200 at a time, at most this many pages. */
const MAX_NAMESPACE_LIST_PAGES = 5;

/** Where one namespace's stream stands in a cross-namespace listing. */
interface AcrossState {
  namespace: string;
  /** The REST cursor of the page the next repo is on; none for the first page. */
  cursor?: string;
  /** Repos of that page already returned. */
  skip: number;
  done?: true;
  failed?: { status: number; message: string };
}

interface AcrossCursor {
  v: 1;
  /** The scope and params the cursor belongs to. */
  key: string;
  states: Array<AcrossState>;
  totalCount?: number;
}

function acrossKey(scope: NamespaceScope, params: ListReposAcrossParams, limit: number): string {
  const names = scope === 'all' ? '*' : [...new Set(scope)].sort();
  return JSON.stringify([names, normalizeSearchTerm(params.search) ?? '', params.sort ?? '', params.direction ?? '', limit]);
}

function encodeAcrossCursor(cursor: AcrossCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  // Byte by byte: spreading a long array into one call overflows the stack.
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The longest cursor `decodeAcrossCursor` reads: plenty for the 200 namespaces `'all'` can list. */
const MAX_ACROSS_CURSOR_LENGTH = 64 * 1024;

function isAcrossState(value: unknown): value is AcrossState {
  return (
    typeof value === 'object' &&
    value !== null &&
    'namespace' in value &&
    typeof value.namespace === 'string' &&
    'skip' in value &&
    typeof value.skip === 'number' &&
    (!('cursor' in value) || value.cursor === undefined || typeof value.cursor === 'string') &&
    (!('done' in value) || value.done === undefined || value.done === true) &&
    (!('failed' in value) ||
      value.failed === undefined ||
      (typeof value.failed === 'object' &&
        value.failed !== null &&
        'status' in value.failed &&
        Number.isInteger(value.failed.status) &&
        'message' in value.failed &&
        typeof value.failed.message === 'string'))
  );
}

function isAcrossCursor(value: unknown): value is AcrossCursor {
  return (
    typeof value === 'object' &&
    value !== null &&
    'v' in value &&
    value.v === 1 &&
    'key' in value &&
    typeof value.key === 'string' &&
    'states' in value &&
    Array.isArray(value.states) &&
    value.states.every(isAcrossState) &&
    (!('totalCount' in value) ||
      value.totalCount === undefined ||
      (typeof value.totalCount === 'number' && Number.isInteger(value.totalCount) && value.totalCount >= 0))
  );
}

function decodeAcrossCursor(value: string, key: string): AcrossCursor | null {
  if (value.length > MAX_ACROSS_CURSOR_LENGTH) {
    return null;
  }
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    return isAcrossCursor(parsed) && parsed.key === key ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Why a decoded cursor cannot be used with `scope`, or `null`. The cursor is
 * plain base64 JSON the caller can edit, so it may only name namespaces of
 * the scope it is passed with (for `'all'`, any namespace name), each once,
 * with a whole `skip`.
 */
function cursorOutsideScope(states: ReadonlyArray<AcrossState>, scope: NamespaceScope): string | null {
  const allowed = scope === 'all' ? null : new Set(scope);
  const seen = new Set<string>();
  for (const state of states) {
    if (allowed ? !allowed.has(state.namespace) : !NAMESPACE_NAME_RE.test(state.namespace)) {
      return `This cursor names namespace "${state.namespace}", which is not in the scope it was passed with; start without a cursor`;
    }
    if (seen.has(state.namespace) || !Number.isSafeInteger(state.skip) || state.skip < 0) {
      return 'This cursor is not one listReposAcross returned; start without a cursor';
    }
    seen.add(state.namespace);
  }
  return null;
}

const REPO_SORT_KEYS: Record<RepoSortField, keyof ArtifactRepo> = {
  created_at: 'created_at',
  updated_at: 'updated_at',
  last_push_at: 'last_push_at',
  name: 'name',
};

/**
 * The order the merged page takes, like the REST list: `created_at`, newest
 * first, by default. Each namespace's own order is kept, so a repo is never
 * lost or repeated even where this compares differently from the API.
 */
function repoComparator(params: ListReposAcrossParams): (a: ArtifactRepoListItem, b: ArtifactRepoListItem) => number {
  const key = REPO_SORT_KEYS[params.sort ?? 'created_at'];
  const direction = params.direction ?? (params.sort === 'name' ? 'asc' : 'desc');
  const sign = direction === 'asc' ? 1 : -1;
  return (a, b) =>
    String(a[key] ?? '').localeCompare(String(b[key] ?? '')) * sign ||
    a.namespace.localeCompare(b.namespace) ||
    a.name.localeCompare(b.name);
}


export interface ArtifactsEffectClient {
  readonly clearObjectCache: () => void;
  /**
   * Drops the ref list this client keeps for one repo, so the next branch or
   * `HEAD` read reads the refs again. Call it after a push; the store's
   * queries call it when the repo is refreshed.
   */
  readonly forgetRefs: (namespace: string, repo: string) => void;
  readonly listNamespaces: (
    params?: ListNamespacesParams
  ) => Effect.Effect<PaginatedResult<ArtifactNamespace>, ArtifactsError>;
  readonly createNamespace: (
    params: CreateNamespaceParams
  ) => Effect.Effect<ArtifactNamespace, ArtifactsError>;
  readonly getNamespace: (namespace: string) => Effect.Effect<ArtifactNamespace, ArtifactsError>;
  readonly deleteNamespace: (namespace: string) => Effect.Effect<void, ArtifactsError>;
  readonly listRepos: (
    namespace: string,
    params?: ListReposParams
  ) => Effect.Effect<PaginatedResult<ArtifactRepo>, ArtifactsError>;
  /**
   * One page of repos from several namespaces (or `'all'`), merged into one
   * order, each with its `namespace`. Reads up to `concurrency` namespaces at
   * a time and at most `maxNamespaces` (else 413). A namespace that fails is
   * named in `errors` instead of failing the page. Page with `cursor`, which
   * holds every namespace's place; it only works with the same scope and params.
   */
  readonly listReposAcross: (
    scope: NamespaceScope,
    params?: ListReposAcrossParams
  ) => Effect.Effect<ReposAcrossPage, ArtifactsError>;
  readonly createRepo: (
    namespace: string,
    params: CreateRepoParams
  ) => Effect.Effect<CreateRepoResult, ArtifactsError>;
  readonly getRepo: (
    namespace: string,
    repo: string
  ) => Effect.Effect<ArtifactRepo, ArtifactsError>;
  readonly deleteRepo: (
    namespace: string,
    repo: string
  ) => Effect.Effect<DeleteResult, ArtifactsError>;
  readonly forkRepo: (
    namespace: string,
    repo: string,
    params: ForkRepoParams
  ) => Effect.Effect<ForkRepoResult, ArtifactsError>;
  readonly importRepo: (
    namespace: string,
    repo: string,
    params: ImportRepoParams
  ) => Effect.Effect<CreateRepoResult, ArtifactsError>;
  /**
   * Branches, tags and the real default branch, from Artifacts' ref list (or
   * git `info/refs` where it has none) through the SDK's `/_sdk/refs` route.
   * Needs a binding, Cloudflare (API token) or proxy transport. Calls for one
   * repo while a read is in flight share it; the list it answers is what
   * branch and `HEAD` reads resolve against. Fails with 413 past 20,000 refs
   * or 8 MiB of `info/refs`.
   */
  readonly listRefs: (namespace: string, repo: string) => Effect.Effect<ArtifactRefs, ArtifactsError>;
  /**
   * One page of history, newest first along first parents. `hasMore` comes
   * from asking for one extra commit, since `log` has no "has more" flag.
   * There is no cursor: page with `offset`.
   */
  readonly listCommits: (
    namespace: string,
    repo: string,
    params?: ListCommitsParams
  ) => Effect.Effect<PaginatedResult<ArtifactCommit>, ArtifactsError>;
  readonly getCommit: (
    namespace: string,
    repo: string,
    hash: string
  ) => Effect.Effect<ArtifactCommit, ArtifactsError>;
  readonly getTree: (
    namespace: string,
    repo: string,
    target: TreeTarget
  ) => Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError>;
  readonly getBlobBytes: (
    namespace: string,
    repo: string,
    blobHash: string,
    options?: BlobReadOptions
  ) => Effect.Effect<Uint8Array, ArtifactsError>;
  readonly getBlob: (
    namespace: string,
    repo: string,
    blobHash: string,
    options?: BlobReadOptions
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly text: string; readonly isBinary: boolean }, ArtifactsError>;
  readonly getFileText: (
    namespace: string,
    repo: string,
    params: FileReadParams
  ) => Effect.Effect<string, ArtifactsError>;
  readonly getRawFile: (
    namespace: string,
    repo: string,
    params: FileReadParams
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly contentType: string | null }, ArtifactsError>;
  readonly getRawFileUrl: (
    namespace: string,
    repo: string,
    params: { ref: string; path: string }
  ) => string | null;
  readonly listTokens: (
    namespace: string,
    repo: string,
    params?: ListTokensParams
  ) => Effect.Effect<PaginatedResult<ArtifactToken>, ArtifactsError>;
  readonly createToken: (
    namespace: string,
    params: CreateTokenParams
  ) => Effect.Effect<CreateTokenResult, ArtifactsError>;
  readonly revokeToken: (
    namespace: string,
    repo: string,
    tokenId: string
  ) => Effect.Effect<DeleteResult, ArtifactsError>;
  readonly getFile: (
    namespace: string,
    repo: string,
    params: FileReadParams & { blobHash?: string }
  ) => Effect.Effect<ArtifactFileResult, ArtifactsError>;
  readonly getFileTree: (
    namespace: string,
    repo: string,
    target: TreeTarget,
    options?: FileTreeOptions
  ) => Effect.Effect<ReadonlyArray<ArtifactTreeNode>, ArtifactsError>;
  readonly listFilePaths: (
    namespace: string,
    repo: string,
    target?: TreeTarget,
    options?: FileTreeOptions
  ) => Effect.Effect<ReadonlyArray<string>, ArtifactsError>;
  readonly getCommitDiff: (
    namespace: string,
    repo: string,
    commitHash: string,
    options?: DiffOptions
  ) => Effect.Effect<ArtifactCommitDiff, ArtifactsError>;
  readonly compareCommits: (
    namespace: string,
    repo: string,
    baseHash: string,
    headHash: string,
    options?: DiffOptions
  ) => Effect.Effect<ArtifactCompareDiff, ArtifactsError>;
  /**
   * For a "last commit" column: walks history from `ref` in windows and finds
   * the newest commit that changed each entry of `dirPath`, within
   * `maxCommits` and `maxTreeReads`; the rest stays in `pending`. `log`
   * follows first parents only, like the API. Fails with 404 for a ref with no
   * commits or a folder missing at the tip, 400 for a file path, and 413 when
   * `maxTreeReads` cannot cover even the tip's folder.
   */
  readonly lastChanges: (
    namespace: string,
    repo: string,
    ref: string,
    dirPath: string,
    options?: LastChangesOptions
  ) => Effect.Effect<ArtifactLastChanges, ArtifactsError>;
  /**
   * Creates `repo` from a template by importing it (fork only works inside
   * one namespace). Waits while Artifacts answers 409 "being imported"
   * (Retry-After), then reads the real default branch with `refs()`. After a
   * gateway timeout it succeeds only when the repo it finds was free before
   * and has the template as its `source`. Fails
   * with 400 or 403 for a refused URL, 409 when the name is taken, 422 for a
   * private or missing remote, and 413 for a remote over 40 MB without `depth`.
   */
  readonly createFromTemplate: (
    namespace: string,
    repo: string,
    params: CreateFromTemplateParams
  ) => Effect.Effect<CreateFromTemplateResult, ArtifactsError>;
  /**
   * Compares two refs (branch, tag or hash) the way a pull request does: finds
   * the merge base, lists the commits only on `headRef`, and diffs the merge
   * base against the head tip. Fails with 422 when the histories share no
   * commit within `maxCommits`.
   */
  readonly compareBranches: (
    namespace: string,
    repo: string,
    baseRef: string,
    headRef: string,
    options?: CompareBranchesOptions
  ) => Effect.Effect<ArtifactBranchCompare, ArtifactsError>;
}

/**
 * Effect v4 service key for the full Artifacts client.
 */
export class ArtifactsService extends Context.Service<
  ArtifactsService,
  ArtifactsEffectClient
>()('@cloudflare/artifacts/Artifacts') {}

const CREATE_REPO_KEYS = ['name', 'description', 'defaultBranch', 'readOnly'];
const FORK_REPO_KEYS = ['name', 'description', 'readOnly', 'defaultBranchOnly'];
const IMPORT_REPO_KEYS = ['url', 'branch', 'depth', 'readOnly'];
const CREATE_TOKEN_KEYS = ['repo', 'scope', 'ttlSeconds', 'allowLongTtl'];
const FILE_KEYS = ['ref', 'path'];
const READ_FILE_KEYS = ['ref', 'path', 'maxBytes'];

/** Engine number options and the least each may be. */
const ENGINE_NUMBER_MINIMUMS = [
  ['concurrency', 1],
  ['maxRetries', 0],
  ['commitCacheSize', 0],
  ['treeCacheSize', 0],
  ['treeCacheEntries', 0],
  ['commitCacheBytes', 0],
  ['blobCacheSize', 0],
  ['blobCacheBytes', 0],
  ['importWaitMs', 0],
] as const;
const ENGINE_OPTION_KEYS = [...ENGINE_NUMBER_MINIMUMS.map(([key]) => key), 'allowTemplateUrl'];

/**
 * Throws a `TypeError` for an engine number that is not a whole number at or
 * above its minimum. `Number(env.X)` with the variable unset is NaN: as
 * `concurrency` it would stall every walk, as `maxRetries` retry forever, and
 * as a cache size remove the cap.
 */
function assertEngineNumbers(options: ArtifactsEngineOptions): void {
  for (const [key, min] of ENGINE_NUMBER_MINIMUMS) {
    const value: unknown = options[key];
    if (value !== undefined && !(typeof value === 'number' && Number.isSafeInteger(value) && value >= min)) {
      throw new TypeError(`engine options: \`${key}\` must be a whole number of at least ${min}, not ${typeof value === 'number' ? String(value) : typeof value}`);
    }
  }
}

/** Per-call limits and offsets: each must be a whole number from 0, since NaN, Infinity or a negative one would lift its cap. */
const CALL_NUMBER_KEYS = new Set(['offset', 'maxBytes', 'maxNamespaces', 'maxDepth', 'maxEntries', 'maxTreeReads', 'maxFiles', 'maxBlobBytes', 'maxTotalBytes', 'maxChangedPaths', 'maxCommits']);

/** A 400 for an unknown key in `params`, or a per-call number that is not a whole number from 0. */
function optionsError(what: string, params: unknown, allowed: ReadonlyArray<string>, options?: { dataObject?: boolean }): ArtifactsError | null {
  const wrong = unknownOptionError(what, params, allowed, options);
  if (wrong || typeof params !== 'object' || params === null) {
    return wrong;
  }
  for (const [key, value] of Object.entries(params)) {
    if (CALL_NUMBER_KEYS.has(key) && value !== undefined && !(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) {
      return createArtifactsError(`${what}: \`${key}\` must be a whole number of at least 0, not ${String(value)}`, 400);
    }
  }
  return null;
}

/** A 400 for a `TreeTarget` object that is not `{ ref?, path? }`. */
function treeTargetError(target: unknown, call: string): ArtifactsError | null {
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    return createArtifactsError(`${call}: pass a tree hash or { ref, path? }`, 400);
  }
  return optionsError(call, target, TREE_REF_KEYS);
}

/** Fails with a 400 that names the new key when `params` has one `allowed` does not list. For `Effect.gen`. */
function knownOptions(what: string, params: unknown, allowed: ReadonlyArray<string>): Effect.Effect<void, ArtifactsError> {
  const wrong = optionsError(what, params, allowed);
  return wrong ? Effect.fail(wrong) : Effect.void;
}

/** `knownOptions`, then `effect()`, which is not called when a key is wrong. */
function withKnownOptions<A>(
  what: string,
  params: unknown,
  allowed: ReadonlyArray<string>,
  effect: () => Effect.Effect<A, ArtifactsError>,
  options?: { dataObject?: boolean }
): Effect.Effect<A, ArtifactsError> {
  const wrong = optionsError(what, params, allowed, options);
  return wrong ? Effect.fail(wrong) : effect();
}

/**
 * Caches are per client and keyed by namespace, repo and hash, so one client
 * can serve many tenants. In a Worker, create the client once at module scope
 * so the caches outlive a request; a client made per request starts empty.
 */
export function makeArtifactsEffectClient(
  transport: ArtifactsTransport,
  options: ArtifactsEngineOptions = {}
): ArtifactsEffectClient {
  assertKnownOptions('engine options', options, ENGINE_OPTION_KEYS);
  assertEngineNumbers(options);
  const templateProblem = options.allowTemplateUrl === undefined ? null : allowTemplateUrlProblem(options.allowTemplateUrl);
  if (templateProblem) {
    throw new TypeError(`engine options: \`allowTemplateUrl\` ${templateProblem}`);
  }
  const concurrency = options.concurrency ?? 8;
  const maxRetries = options.maxRetries ?? 2;
  const importWaitMs = options.importWaitMs ?? DEFAULT_IMPORT_WAIT_MS;
  const objects = makeObjectCache(options);
  const listTreeFiles = treeListingOf(transport);

  /** `waitWhileBusy: false` fails at once on 409 "being imported" instead of waiting `importWaitMs`. */
  function requestEffect<T>(
    req: Omit<TransportRequest, 'signal'>,
    { waitWhileBusy = true }: { waitWhileBusy?: boolean } = {}
  ): Effect.Effect<TransportResponse<T>, ArtifactsError> {
    // `..` in a name, ref, path or token id would move the request out of its repo.
    const unsafe = unsafeRequestError(req);
    if (unsafe) {
      return Effect.fail(unsafe);
    }
    const attempt = Effect.tryPromise({
      try: (signal) => transport.request<T>({ ...req, signal }),
      catch: toArtifactsError,
    });
    return req.method === 'GET' ? withReadRetries(attempt, waitWhileBusy) : attempt;
  }

  /**
   * A read, retried as every GET is. Wait what `Retry-After` asks, else back
   * off from 150 ms. A longer wait than the cap fails at once, so the app can
   * say when to try again. A repo that is still importing answers 409 busy
   * until it is done: wait that out separately, up to `importWaitMs`, so a
   * read right after an import does not fail.
   */
  function withReadRetries<A>(attempt: Effect.Effect<A, ArtifactsError>, waitWhileBusy = true): Effect.Effect<A, ArtifactsError> {
    const withRetries = (
      retry: number,
      busySince: number | undefined,
      busyWaits = 0
    ): Effect.Effect<A, ArtifactsError> =>
      attempt.pipe(
        Effect.catch((error) => {
          const wait = error.retryAfterSeconds;
          if (error.isBusy) {
            if (!waitWhileBusy) {
              return Effect.fail(error);
            }
            const since = busySince ?? Date.now();
            const delayMs = Math.max(MIN_BUSY_WAIT_MS, (wait ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000);
            if (importWaitMs <= 0 || busyWaits >= MAX_BUSY_WAITS || Date.now() + delayMs - since > importWaitMs) {
              return Effect.fail(error);
            }
            return Effect.sleep(Duration.millis(delayMs)).pipe(Effect.andThen(withRetries(retry, since, busyWaits + 1)));
          }
          if (retry >= maxRetries || !error.isRetryable || (wait !== undefined && wait > MAX_RETRY_AFTER_SECONDS)) {
            return Effect.fail(error);
          }
          // Full jitter: parallel reads that failed together don't all retry together.
          const delay = wait === undefined ? Duration.millis(Math.random() * 150 * 2 ** (retry + 1)) : Duration.seconds(wait);
          return Effect.sleep(delay).pipe(Effect.andThen(withRetries(retry + 1, busySince)));
        })
      );
    return withRetries(0, undefined);
  }

  const listNamespaces: ArtifactsEffectClient['listNamespaces'] = (params = {}) =>
    withKnownOptions('listNamespaces', params, LIST_NAMESPACES_KEYS, () => {
      const limit = params.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1) {
        return Effect.fail(createArtifactsError('limit must be a whole number of at least 1', 400));
      }
      return requestEffect<Array<ArtifactNamespace>>({
        method: 'GET',
        path: artifactsPath(['namespaces']),
        query: { limit, cursor: params.cursor },
      }).pipe(Effect.map((res) => toPage(res, limit)));
    });

  const createNamespace: ArtifactsEffectClient['createNamespace'] = (params) =>
    withKnownOptions('createNamespace', params, ['namespace', 'jurisdiction'], () =>
      requestEffect<ArtifactNamespace>({
        method: 'POST',
        path: artifactsPath(['namespaces']),
        body: { namespace: params.namespace, jurisdiction: params.jurisdiction },
      }).pipe(Effect.map((res) => res.data))
    );

  const getNamespace: ArtifactsEffectClient['getNamespace'] = (namespace) =>
    requestEffect<ArtifactNamespace>({
      method: 'GET',
      path: artifactsPath(['namespaces', namespace]),
    }).pipe(Effect.map((res) => res.data));

  const deleteNamespace: ArtifactsEffectClient['deleteNamespace'] = (namespace) =>
    requestEffect<unknown>({
      method: 'DELETE',
      path: artifactsPath(['namespaces', namespace]),
    }).pipe(
      // As `deleteRepo`, for every repo it held: a namespace made again under the name is someone else's.
      Effect.tap(() => Effect.sync(() => objects.forget({ namespace }))),
      Effect.asVoid
    );

  const listRepos: ArtifactsEffectClient['listRepos'] = (namespace, params = {}) =>
    withKnownOptions('listRepos', params, LIST_REPOS_KEYS, () =>
      Effect.gen(function* () {
        const limit = params.limit ?? DEFAULT_PAGE_SIZE;
        if (!Number.isInteger(limit) || limit < 1 || limit > REPOS_MAX_PAGE_SIZE) {
          return yield* Effect.fail(createArtifactsError(`limit must be a whole number from 1 to ${REPOS_MAX_PAGE_SIZE}`, 400));
        }
        const path = artifactsPath(['namespaces', namespace, 'repos']);
        const query = {
          limit,
          cursor: params.cursor,
          search: normalizeSearchTerm(params.search),
          sort: params.sort,
          // REST defaults every sort to desc; send asc explicitly so name lists read A–Z.
          direction: params.direction ?? (params.sort === 'name' ? 'asc' : undefined),
        };
        const res = yield* requestEffect<Array<ArtifactRepo>>({ method: 'GET', path, query });
        const page = toPage(res, limit);
        if (!page.hasMore || !page.cursor || res.resultInfo?.has_more === true) {
          return page;
        }
        const sent = res.resultInfo?.count ?? page.items.length;
        if (params.cursor === undefined && page.totalCount !== undefined) {
          return sent < page.totalCount ? page : { ...page, hasMore: false, cursor: undefined };
        }
        // REST sends a cursor on an exact full last page; peek one row so "Load more" never opens an empty page.
        const peekRes = yield* requestEffect<Array<ArtifactRepo>>({
          method: 'GET',
          path,
          query: { ...query, limit: 1, cursor: page.cursor },
        });
        const peek = toPage(peekRes, 1);
        if (peek.items.length > 0) {
          return page;
        }
        if (peek.hasMore && peek.cursor) {
          return { ...page, cursor: peek.cursor };
        }
        return { ...page, hasMore: false, cursor: undefined };
      })
    );

  /** The namespaces `'all'` stands for: every listed one with repos, up to `maxNamespaces`. */
  const namespacesWithRepos = (maxNamespaces: number): Effect.Effect<Array<string>, ArtifactsError> =>
    Effect.gen(function* () {
      const names: Array<string> = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_NAMESPACE_LIST_PAGES; page++) {
        const result = yield* listNamespaces({ limit: REPOS_MAX_PAGE_SIZE, cursor });
        // Empty namespaces cost a request and add nothing (Dash's index skips them too).
        names.push(...result.items.filter((ns) => ns.repo_count !== 0).map((ns) => ns.namespace));
        if (names.length > maxNamespaces) {
          return yield* Effect.fail(overBudget({ what: 'Listing repos across namespaces', amount: `${maxNamespaces} namespaces`, option: 'maxNamespaces' }));
        }
        // A page `filterNamespaces` emptied can still have more after it.
        if (!result.hasMore) {
          return names;
        }
        cursor = result.cursor;
      }
      return yield* Effect.fail(
        overBudget({ what: 'Listing repos across namespaces', amount: `${MAX_NAMESPACE_LIST_PAGES * REPOS_MAX_PAGE_SIZE} listed namespaces` })
      );
    });

  /**
   * The repos the caller may see in `namespace`, for a search that matches the
   * namespace's name: an unsearched list sends no total through a proxy's
   * `filterRepos` or from REST. Read like a search, page by page after the
   * filter and at most `LIST_SCAN_MAX_REPOS` repos; `undefined` past that or
   * when a page fails, never a count of repos the caller may not see.
   */
  const countRepos = (namespace: string): Effect.Effect<number | undefined> =>
    Effect.gen(function* () {
      let count = 0;
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (;;) {
        const page = yield* listRepos(namespace, { limit: REPOS_MAX_PAGE_SIZE, cursor });
        count += page.items.length;
        if (count > LIST_SCAN_MAX_REPOS) {
          return undefined;
        }
        if (!page.hasMore || !page.cursor || seen.has(page.cursor)) {
          return count;
        }
        seen.add(page.cursor);
        cursor = page.cursor;
      }
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  const listReposAcross: ArtifactsEffectClient['listReposAcross'] = (scope, params = {}) =>
    Effect.gen(function* () {
      yield* knownOptions('listReposAcross', params, LIST_REPOS_ACROSS_KEYS);
      const limit = params.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > REPOS_MAX_PAGE_SIZE) {
        return yield* Effect.fail(createArtifactsError(`limit must be a whole number from 1 to ${REPOS_MAX_PAGE_SIZE}`, 400));
      }
      const maxNamespaces = params.maxNamespaces ?? DEFAULT_MAX_NAMESPACES;
      const search = normalizeSearchTerm(params.search);
      const key = acrossKey(scope, params, limit);

      let states: Array<AcrossState>;
      let carriedTotalCount: number | undefined;
      if (params.cursor) {
        const decoded = decodeAcrossCursor(params.cursor, key);
        if (!decoded) {
          return yield* Effect.fail(
            createArtifactsError('This cursor is from another listing; pass the same scope and params, or start without a cursor', 400)
          );
        }
        const scopeError = cursorOutsideScope(decoded.states, scope);
        if (scopeError) {
          return yield* Effect.fail(createArtifactsError(scopeError, 400));
        }
        // The same cap as a first page: the cursor is the caller's to edit.
        if (decoded.states.length > maxNamespaces) {
          return yield* Effect.fail(overBudget({ what: 'Listing repos across namespaces', amount: `${maxNamespaces} namespaces`, option: 'maxNamespaces' }));
        }
        carriedTotalCount = decoded.totalCount;
        // Rebuilt from the checked fields, so no extra key a caller added rides along to the next cursor.
        states = decoded.states.map(({ namespace, cursor, skip, done, failed }) => {
          const state: AcrossState = { namespace, skip };
          if (cursor !== undefined) {
            state.cursor = cursor;
          }
          if (done) {
            state.done = done;
          }
          if (failed) {
            state.failed = { status: failed.status, message: failed.message };
          }
          return state;
        });
      } else {
        const names = scope === 'all' ? yield* namespacesWithRepos(maxNamespaces) : [...new Set(scope)];
        if (names.length > maxNamespaces) {
          return yield* Effect.fail(overBudget({ what: 'Listing repos across namespaces', amount: `${maxNamespaces} namespaces`, option: 'maxNamespaces' }));
        }
        states = [...names].sort().map((namespace) => ({ namespace, skip: 0 }));
      }

      interface Stream {
        state: AcrossState;
        /** The cursor the buffered page was read with. */
        pageCursor: string | undefined;
        /** Repos of that page returned so far, counting the ones skipped. */
        consumed: number;
        buffer: Array<ArtifactRepoListItem>;
        next: string | undefined;
        /** Pages in a row that came back empty but had more (a proxy's `filterRepos`). */
        emptyReads: number;
        totalCount?: number;
        error?: ArtifactsError;
      }

      // A namespace whose own name matches `search` contributes every repo the caller may see in it,
      // unless it is the only namespace in scope (already picked) or `_default` (a name no user sees).
      const matchesNamespace = (namespace: string) =>
        search !== undefined && states.length > 1 && namespace !== DEFAULT_NAMESPACE && namespace.toLowerCase().includes(search);

      const read = (stream: Stream, cursor: string | undefined, skip: number) =>
        Effect.gen(function* () {
          const { namespace } = stream.state;
          const wholeNamespace = matchesNamespace(namespace);
          const result = yield* Effect.result(
            listRepos(namespace, { limit, cursor, search: wholeNamespace ? undefined : search, sort: params.sort, direction: params.direction })
          );
          if (result._tag === 'Failure') {
            stream.error = result.failure;
            stream.buffer = [];
            stream.next = undefined;
            return stream;
          }
          const page = result.success;
          stream.pageCursor = cursor;
          stream.consumed = Math.min(skip, page.items.length);
          stream.buffer = page.items.slice(skip).map((repo) => ({ ...repo, namespace }));
          // An empty page can still have more: `filterRepos` may have trimmed it.
          stream.next = page.hasMore ? page.cursor : undefined;
          stream.emptyReads = page.items.length === 0 ? stream.emptyReads + 1 : 0;
          if (cursor === undefined) {
            stream.totalCount = page.totalCount ?? (!page.hasMore ? page.items.length : undefined);
            if (stream.totalCount === undefined && wholeNamespace) {
              stream.totalCount = yield* countRepos(namespace);
            }
          }
          return stream;
        });

      const streams: Array<Stream> = states.map((state) => ({
        state,
        pageCursor: state.cursor,
        consumed: state.skip,
        buffer: [],
        next: undefined,
        emptyReads: 0,
      }));
      const open = streams.filter((s) => !s.state.done && !s.state.failed);
      yield* Effect.forEach(open, (s) => read(s, s.state.cursor, s.state.skip), { concurrency });

      // k-way merge. A namespace that runs out of buffered repos but has more is
      // read again first, so its next repo competes; that is at most one more
      // request per namespace, since a page holds `limit` repos.
      const compare = repoComparator(params);
      const items: Array<ArtifactRepoListItem> = [];
      while (items.length < limit) {
        const starving = open.filter((s) => !s.error && s.buffer.length === 0 && s.next !== undefined);
        // A namespace whose pages keep coming back empty ends this page early,
        // so its later repos are not placed out of order; the cursor goes on from it.
        if (starving.some((s) => s.emptyReads >= MAX_EMPTY_REPO_PAGES)) {
          break;
        }
        if (starving.length > 0) {
          yield* Effect.forEach(starving, (s) => read(s, s.next, 0), { concurrency });
          continue;
        }
        let best: Stream | undefined;
        for (const s of open) {
          const head = s.buffer[0];
          const bestHead = best?.buffer[0];
          if (head && (!bestHead || compare(head, bestHead) < 0)) {
            best = s;
          }
        }
        const picked = best?.buffer.shift();
        if (!best || !picked) {
          break;
        }
        best.consumed++;
        items.push(picked);
      }

      const nextStates = streams.map((s): AcrossState => {
        const { namespace } = s.state;
        if (s.state.done || s.state.failed) {
          return s.state;
        }
        if (s.error) {
          return { namespace, skip: 0, failed: { status: s.error.status, message: s.error.message } };
        }
        if (s.buffer.length > 0) {
          return { namespace, cursor: s.pageCursor, skip: s.consumed };
        }
        return s.next === undefined ? { namespace, skip: 0, done: true } : { namespace, cursor: s.next, skip: 0 };
      });

      const errors = streams.flatMap((s) => {
        const failed = nextStates.find((state) => state.namespace === s.state.namespace)?.failed;
        if (!failed) {
          return [];
        }
        return [{ namespace: s.state.namespace, error: s.error ?? createArtifactsError(failed.message, failed.status) }];
      });
      const first = errors[0];
      if (first && errors.length === streams.length) {
        // Every namespace failed: a denial or a missing namespace says more than a
        // passing 5xx, and makes a cache drop the page it showed before.
        const decisive = errors.find(({ error }) => error.isUnauthorized) ?? errors.find(({ error }) => error.isNotFound) ?? first;
        return yield* Effect.fail(decisive.error);
      }
      const hasMore = nextStates.some((state) => !state.done && !state.failed);
      const totalCount =
        errors.length > 0
          ? undefined
          : params.cursor
            ? carriedTotalCount
            : streams.every((s) => s.totalCount !== undefined)
              ? streams.reduce((sum, s) => sum + (s.totalCount ?? 0), 0)
              : undefined;
      return {
        items,
        hasMore,
        cursor: hasMore
          ? encodeAcrossCursor(totalCount === undefined ? { v: 1, key, states: nextStates } : { v: 1, key, states: nextStates, totalCount })
          : undefined,
        totalCount,
        namespaces: states.map((state) => state.namespace),
        errors,
      };
    });

  const createRepo: ArtifactsEffectClient['createRepo'] = (namespace, params) =>
    withKnownOptions('createRepo', params, CREATE_REPO_KEYS, () =>
      requestEffect<CreateRepoResult>({
        method: 'POST',
        path: artifactsPath(['namespaces', namespace, 'repos']),
        body: { name: params.name, description: params.description, default_branch: params.defaultBranch, read_only: params.readOnly },
      }).pipe(Effect.map((res) => res.data))
    );

  const getRepo: ArtifactsEffectClient['getRepo'] = (namespace, repo) =>
    requestEffect<ArtifactRepo>({
      method: 'GET',
      path: artifactsPath(['namespaces', namespace, 'repos', repo]),
    }).pipe(Effect.map((res) => res.data));

  const deleteRepo: ArtifactsEffectClient['deleteRepo'] = (namespace, repo) =>
    requestEffect<DeleteResult>({
      method: 'DELETE',
      path: artifactsPath(['namespaces', namespace, 'repos', repo]),
    }).pipe(
      // A new repo can take the name; it must not be served the old one's objects.
      Effect.tap(() => Effect.sync(() => objects.forget({ namespace, repo }))),
      Effect.map((res) => res.data)
    );

  const forkRepo: ArtifactsEffectClient['forkRepo'] = (namespace, repo, params) =>
    withKnownOptions('forkRepo', params, FORK_REPO_KEYS, () =>
      requestEffect<ForkRepoResult>({
        method: 'POST',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, 'fork']),
        body: {
          name: params.name,
          description: params.description,
          read_only: params.readOnly,
          default_branch_only: params.defaultBranchOnly,
        },
      }).pipe(Effect.map((res) => res.data))
    );

  const importRepo: ArtifactsEffectClient['importRepo'] = (namespace, repo, params) =>
    withKnownOptions('importRepo', params, IMPORT_REPO_KEYS, () =>
      requestEffect<CreateRepoResult>({
        method: 'POST',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, 'import']),
        body: { url: params.url, branch: params.branch, depth: params.depth, read_only: params.readOnly },
      }).pipe(Effect.map((res) => res.data))
    );

  const listRefs: ArtifactsEffectClient['listRefs'] = (namespace, repo) =>
    objects.readRefs(
      namespace,
      repo,
      requestEffect<ArtifactRefs>({
        method: 'GET',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, SDK_REFS_ACTION, 'refs']),
      }).pipe(Effect.map((res) => res.data))
    );

  const refResolver = makeRefResolver({ cache: objects, listRefs });

  const listCommits: ArtifactsEffectClient['listCommits'] = (namespace, repo, params = {}) =>
    withKnownOptions('listCommits', params, LIST_COMMITS_KEYS, () => {
      const limit = params.limit ?? DEFAULT_PAGE_SIZE;
      // REST `log` answers at most 1,000, so a bigger page would quietly end the history early.
      if (!Number.isInteger(limit) || limit < 1 || limit > LOG_MAX_LIMIT) {
        return Effect.fail(createArtifactsError(`limit must be a whole number from 1 to ${LOG_MAX_LIMIT}`, 400));
      }
      // `log` caps limit at 1000, so at the cap a full page is the best "has more" guess.
      const ask = Math.min(limit + 1, LOG_MAX_LIMIT);
      return refResolver.resolve(namespace, repo, params.ref, 'listCommits', 'log').pipe(
        Effect.flatMap((ref) =>
          objects.within((cache) =>
            requestEffect<Array<ArtifactCommitWire>>({
              method: 'GET',
              path: artifactsPath(['namespaces', namespace, 'repos', repo, 'log']),
              query: { ref, limit: ask, offset: params.offset },
            }).pipe(
              Effect.flatMap((res) => decodeCommits(res.data ?? [])),
              Effect.tap((commits) =>
                Effect.sync(() => {
                  for (const commit of commits) {
                    cache.put('commit', namespace, repo, commit.hash, commit);
                  }
                })
              ),
              Effect.map((commits) => ({
                items: commits.slice(0, limit),
                hasMore: commits.length > limit || (ask === limit && commits.length === limit),
              }))
            )
          )
        )
      );
    });

  /** A commit, tree or blob from the cache, else read and cached: a hash never changes. */
  const readObject = <W, K extends Exclude<ObjectKind, 'paths'>>(
    namespace: string,
    repo: string,
    kind: K,
    hash: string,
    decode: (res: TransportResponse<W>) => Effect.Effect<ObjectOf[K], ArtifactsError>
  ): Effect.Effect<ObjectOf[K], ArtifactsError> =>
    Effect.suspend(() => {
      const cached = objects.get(kind, namespace, repo, hash);
      if (cached) {return Effect.succeed(cached);}
      return objects.within((cache) =>
        requestEffect<W>({
          method: 'GET',
          path: artifactsPath(['namespaces', namespace, 'repos', repo, kind, hash]),
          responseType: kind === 'blob' ? 'bytes' : undefined,
        }).pipe(
          Effect.flatMap(decode),
          Effect.map((value) => {
            cache.put(kind, namespace, repo, hash, value);
            return value;
          })
        )
      );
    });

  const getCommit: ArtifactsEffectClient['getCommit'] = (namespace, repo, given) =>
    refResolver.resolve(namespace, repo, given, 'getCommit', { hash: 'Read a branch tip with listCommits({ ref, limit: 1 }).' }).pipe(
      Effect.flatMap((hash) =>
        readObject(namespace, repo, 'commit', hash, (res: TransportResponse<ArtifactCommitWire>) =>
          decodeCommits([res.data]).pipe(
            Effect.flatMap(([commit]) =>
              commit ? Effect.succeed(commit) : Effect.fail(new ArtifactsError(`Artifacts API sent no commit for ${hash}`, { status: 0 }))
            )
          )
        )
      )
    );

  const getTreeByHash = (
    namespace: string,
    repo: string,
    treeHash: string
  ): Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError> =>
    readObject(namespace, repo, 'tree', treeHash, (res: TransportResponse<Array<ArtifactTreeEntry>>) =>
      Effect.succeed(sortTreeEntries(res.data ?? []))
    );

  /** Walks `segments` from `rootTreeHash` and returns the target directory's tree hash, or why there is none. */
  const walkToDir = (
    namespace: string,
    repo: string,
    rootTreeHash: string,
    segments: ReadonlyArray<string>,
    readTree: (hash: string) => Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError> = (hash) =>
      getTreeByHash(namespace, repo, hash)
  ): Effect.Effect<{ hash: string; missing?: undefined } | { hash?: undefined; missing: 'path' | 'file' }, ArtifactsError> =>
    Effect.gen(function* () {
      let hash = rootTreeHash;
      for (const segment of segments) {
        const entries = yield* readTree(hash);
        const found = entries.find((entry) => entry.name === segment);
        if (found?.type !== 'tree') {
          return { missing: found ? 'file' : 'path' } as const;
        }
        hash = found.hash;
      }
      return { hash };
    });

  /** Resolves either a 40-char tree hash or `{ ref?, path? }` to the target folder's tree hash and normalized path prefix. */
  const resolveTreeTarget = (
    namespace: string,
    repo: string,
    target: TreeTarget,
    call: string,
    readTree?: (hash: string) => Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError>
  ): Effect.Effect<{ treeHash: string; prefix: string; commit?: string }, ArtifactsError> => {
    if (typeof target === 'string') {
      return Effect.succeed({ treeHash: target, prefix: '' });
    }
    const wrong = treeTargetError(target, call);
    if (wrong) {
      return Effect.fail(wrong);
    }
    return Effect.suspend(() => {
      const segments = normalizeDirSegments(target.path);
      const path = segments.join('/');
      return refResolver.readAt(namespace, repo, target.ref, call, (resolved) =>
        Effect.gen(function* () {
          const atLabel = target.ref || resolved;
          let commit: ArtifactCommit;
          if (FULL_HASH_RE.test(resolved)) {
            commit = yield* getCommit(namespace, repo, resolved);
          } else {
            const page = yield* listCommits(namespace, repo, { ref: resolved, limit: 1 });
            const tip = page.items[0];
            if (!tip) {
              return yield* Effect.fail(new ArtifactsRefNotFoundError(`Ref "${atLabel}" not found`));
            }
            commit = tip;
          }
          const rootTreeHash = commit.treeHash;
          const dir = yield* walkToDir(namespace, repo, rootTreeHash, segments, readTree);
          if (dir.missing) {
            return yield* Effect.fail(
              dir.missing === 'file'
                ? createArtifactsError(`${call}: "${path}" is a file at "${atLabel}", not a folder`, 400)
                : createArtifactsError(`Folder "${path}" not found at "${atLabel}"`, 404)
            );
          }
          return { treeHash: dir.hash, prefix: path, commit: commit.hash };
        })
      );
    });
  };

  const getTree: ArtifactsEffectClient['getTree'] = (namespace, repo, target) =>
    typeof target === 'string'
      ? getTreeByHash(namespace, repo, target)
      : resolveTreeTarget(namespace, repo, target, 'getTree').pipe(
          Effect.flatMap(({ treeHash }) => getTreeByHash(namespace, repo, treeHash))
        );

  /** With `maxBytes`, a cached blob is checked and a new one streamed and stopped past it (413). Returns the cached buffer; public callers copy it. */
  const readBlobBytes = (
    namespace: string,
    repo: string,
    blobHash: string,
    maxBytes: number | undefined
  ): Effect.Effect<Uint8Array, ArtifactsError> => {
    if (maxBytes === undefined) {
      return readObject(namespace, repo, 'blob', blobHash, (res: TransportResponse<Uint8Array>) => Effect.succeed(res.data));
    }
    const cached = objects.get('blob', namespace, repo, blobHash);
    if (cached) {
      return cached.byteLength > maxBytes ? Effect.fail(overMaxBytes(maxBytes)) : Effect.succeed(cached);
    }
    return objects.within((cache) =>
      readFileBytes({ path: artifactsPath(['namespaces', namespace, 'repos', repo, 'blob', blobHash]) }, maxBytes).pipe(
        Effect.map(({ bytes }) => bytes),
        Effect.tap((bytes) => Effect.sync(() => cache.put('blob', namespace, repo, blobHash, bytes)))
      )
    );
  };

  /** Always copies into a plain Uint8Array so mutating the returned bytes (even from a Buffer-backed transport) cannot corrupt the blob cache. */
  const getBlobBytes: ArtifactsEffectClient['getBlobBytes'] = (namespace, repo, blobHash, options) =>
    withKnownOptions('getBlobBytes', options, ['maxBytes'], () =>
      readBlobBytes(namespace, repo, blobHash, options?.maxBytes).pipe(Effect.map((bytes) => new Uint8Array(bytes)))
    );

  const getBlob: ArtifactsEffectClient['getBlob'] = (namespace, repo, blobHash, options) =>
    getBlobBytes(namespace, repo, blobHash, options).pipe(Effect.map((bytes) => ({ bytes, ...blobText(bytes) })));

  /** A GET body read only up to `cap + 1` bytes (see `readCapped`). Interrupting it, as a closed preview or a dropped diff does, cancels the body. */
  const requestCapped = (
    req: Pick<TransportRequest, 'path' | 'query'>,
    cap: number
  ): Effect.Effect<{ bytes: Uint8Array | null; read: number; contentType: string | null }, ArtifactsError> =>
    requestEffect<Uint8Array | ReadableStream<Uint8Array>>({ method: 'GET', ...req, responseType: 'stream' }).pipe(
      Effect.flatMap((res) =>
        Effect.tryPromise({ try: (signal) => readCapped(res.data, cap, res.contentLength, signal), catch: toArtifactsError }).pipe(
          Effect.map(({ bytes, read }) => ({ bytes, read, contentType: res.contentType ?? null }))
        )
      )
    );

  /** A file's bytes; with `maxBytes`, streamed and stopped past it (413), so a huge file is never buffered whole. */
  const readFileBytes = (
    req: Pick<TransportRequest, 'path' | 'query'>,
    maxBytes: number | undefined
  ): Effect.Effect<{ bytes: Uint8Array; contentType: string | null }, ArtifactsError> => {
    if (maxBytes === undefined) {
      return requestEffect<Uint8Array>({ method: 'GET', ...req, responseType: 'bytes' }).pipe(
        Effect.map((res) => ({ bytes: res.data, contentType: res.contentType ?? null }))
      );
    }
    return requestCapped(req, maxBytes).pipe(
      Effect.flatMap(({ bytes, contentType }) => (bytes ? Effect.succeed({ bytes, contentType }) : Effect.fail(overMaxBytes(maxBytes))))
    );
  };

  const getFileText: ArtifactsEffectClient['getFileText'] = (namespace, repo, params) =>
    withKnownOptions('getFileText', params, READ_FILE_KEYS, () =>
      refResolver.readAt(namespace, repo, params.ref, 'getFileText', (ref) => {
        const req = { path: artifactsPath(['namespaces', namespace, 'repos', repo, 'file']), query: { ref, path: params.path } };
        return params.maxBytes === undefined
          ? requestEffect<string>({ method: 'GET', ...req, responseType: 'text' }).pipe(Effect.map((res) => res.data))
          : readFileBytes(req, params.maxBytes).pipe(Effect.map(({ bytes }) => new TextDecoder().decode(bytes)));
      })
    );

  const getRawFile: ArtifactsEffectClient['getRawFile'] = (namespace, repo, params) =>
    withKnownOptions('getRawFile', params, READ_FILE_KEYS, () =>
      refResolver.readAt(namespace, repo, params.ref, 'getRawFile', (ref) =>
        readFileBytes({ path: artifactsPath(['namespaces', namespace, 'repos', repo, 'raw', ref], params.path) }, params.maxBytes).pipe(
          Effect.map(({ bytes, contentType }) => ({ bytes: new Uint8Array(bytes), contentType }))
        )
      )
    );

  const getRawFileUrl: ArtifactsEffectClient['getRawFileUrl'] = (namespace, repo, params) => {
    const wrongKey = unknownOptionError('getRawFileUrl', params, FILE_KEYS);
    if (wrongKey) {
      throw wrongKey;
    }
    if (!transport.getRawUrl) {
      return null;
    }
    return transport.getRawUrl(namespace, repo, refResolver.resolveNow(namespace, repo, params.ref, 'getRawFileUrl'), params.path);
  };

  const listTokens: ArtifactsEffectClient['listTokens'] = (namespace, repo, params = {}) =>
    withKnownOptions('listTokens', params, LIST_TOKENS_KEYS, () => {
      const page = params.page ?? 1;
      const perPage = params.perPage ?? TOKENS_PAGE_SIZE;
      if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > TOKENS_MAX_PAGE_SIZE) {
        return Effect.fail(createArtifactsError(`page must be 1 or more and perPage 1 to ${TOKENS_MAX_PAGE_SIZE}`, 400));
      }
      return requestEffect<Array<ArtifactToken>>({
        method: 'GET',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, 'tokens']),
        query: { state: params.state, page, per_page: perPage },
      }).pipe(
        Effect.map((res) => {
          const items = res.data ?? [];
          const total = res.resultInfo?.total_count;
          return {
            items,
            hasMore: total === undefined ? items.length === perPage : page * perPage < total,
            totalCount: total,
          };
        })
      );
    });

  const createToken: ArtifactsEffectClient['createToken'] = (namespace, params) =>
    withKnownOptions('createToken', params, CREATE_TOKEN_KEYS, () => {
      const ttl = params.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
      // `scope` is required by the types; callers without types still get a clear error.
      if (params.scope !== 'read' && params.scope !== 'write') {
        return Effect.fail(createArtifactsError("createToken needs scope: 'read' or 'write'", 400));
      }
      if (!Number.isInteger(ttl) || ttl < 60 || ttl > MAX_TOKEN_TTL_SECONDS) {
        return Effect.fail(createArtifactsError(`ttlSeconds must be whole seconds from 60 to ${MAX_TOKEN_TTL_SECONDS} (got ${ttl})`, 400));
      }
      if (ttl > LONG_TOKEN_TTL_SECONDS && !params.allowLongTtl) {
        const days = Math.round(ttl / 86_400);
        return Effect.fail(
          createArtifactsError(
            `ttlSeconds is in seconds: ${ttl} is about ${days} days. Pass allowLongTtl: true for a token over 30 days.`,
            400
          )
        );
      }
      return requestEffect<CreateTokenResultWire>({
        method: 'POST',
        path: artifactsPath(['namespaces', namespace, 'tokens']),
        body: { repo: params.repo, scope: params.scope, ttl },
      }).pipe(
        Effect.flatMap((res) =>
          Effect.try({
            try: () => {
              const plaintext = readCreatedToken(res.data);
              return {
                id: res.data.id,
                plaintext,
                scope: res.data.scope,
                expires_at: res.data.expires_at,
              };
            },
            catch: toArtifactsError,
          })
        )
      );
    });

  const revokeToken: ArtifactsEffectClient['revokeToken'] = (namespace, repo, tokenId) =>
    requestEffect<DeleteResult>({
      method: 'DELETE',
      path: artifactsPath(['namespaces', namespace, 'tokens', tokenId]),
      // Every transport revokes only a token of this repo: a binding looks it up
      // there, and REST (which revokes by id anywhere) checks the repo's tokens first.
      query: { repo },
    }).pipe(Effect.map((res) => res.data));

  const getFile: ArtifactsEffectClient['getFile'] = (namespace, repo, params) =>
    withKnownOptions('getFile', params, GET_FILE_KEYS, () => {
      const result = (bytes: Uint8Array, cacheKey: string): ArtifactFileResult => {
        const { text, isBinary } = blobText(bytes);
        return {
          path: params.path,
          ref: params.ref,
          file: { name: params.path, contents: text, cacheKey },
          isBinary,
          size: bytes.byteLength,
          lineCount: isBinary ? 0 : countLines(text),
        };
      };
      const { blobHash, maxBytes } = params;
      if (blobHash) {
        return readBlobBytes(namespace, repo, blobHash, maxBytes).pipe(
          Effect.map((bytes) => result(bytes, blobHash))
        );
      }
      // Read bytes, like `getBlob`: decoding a binary file as text first inflates its size.
      return refResolver.readAt(namespace, repo, params.ref, 'getFile', (ref) =>
        readFileBytes({ path: artifactsPath(['namespaces', namespace, 'repos', repo, 'file']), query: { ref, path: params.path } }, maxBytes).pipe(
          Effect.map(({ bytes }) => result(bytes, `${namespace}/${repo}@${ref}:${params.path}`))
        )
      );
    });

  /**
   * One walk's state: the folder reads it made (each distinct tree once, behind
   * one gate of `concurrency`) and what it has needed so far. Made per run, so
   * the same Effect can run again.
   */
  const startWalk = (namespace: string, repo: string, opts: FileTreeOptions | undefined, failOnMaxDepth: boolean) => {
    const maxDepth = opts?.maxDepth ?? DEFAULT_TREE_MAX_DEPTH;
    const maxEntries = opts?.maxEntries ?? DEFAULT_TREE_MAX_ENTRIES;
    const maxTreeReads = opts?.maxTreeReads ?? DEFAULT_TREE_MAX_TREE_READS;
    // Shared subtrees repeat in the result, so count nodes, not requests.
    let entries = 0;
    let folderLevels = 0;
    let overReads = false;
    let priorReads = 0;
    const gate = Semaphore.makeUnsafe(concurrency);
    // Counts the descent to `path` too.
    const reads = new Map<string, Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError>>();
    const readTree = (hash: string): Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError> =>
      Effect.suspend(() => {
        const known = reads.get(hash);
        if (known) {
          return known;
        }
        if (priorReads + reads.size >= maxTreeReads) {
          overReads = true;
          return Effect.fail(overBudget({ what: 'This file tree', amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' }));
        }
        return Effect.cached(gate.withPermits(1)(getTreeByHash(namespace, repo, hash))).pipe(
          Effect.flatMap((read) => {
            reads.set(hash, read);
            return read;
          })
        );
      });

    const walk = (hash: string, dirPrefix: string, depth: number): Effect.Effect<Array<ArtifactTreeNode>, ArtifactsError> =>
      readTree(hash).pipe(
        Effect.flatMap((list) => {
          entries += list.length;
          if (entries > maxEntries) {
            return Effect.fail(overBudget({ what: 'This file tree', amount: `${maxEntries} entries`, option: 'maxEntries' }));
          }
          return Effect.forEach(
            list,
            (entry) => {
              const fullPath = dirPrefix ? `${dirPrefix}/${entry.name}` : entry.name;
              if (entry.type === 'tree') {
                folderLevels = Math.max(folderLevels, depth + 1);
                if (depth < maxDepth) {
                  return walk(entry.hash, fullPath, depth + 1).pipe(
                    Effect.map((children): ArtifactTreeNode => ({ ...entry, path: fullPath, children }))
                  );
                }
                if (failOnMaxDepth) {
                  return Effect.fail(overBudget({ what: 'Listing file paths', amount: `${maxDepth} folder levels`, option: 'maxDepth' }));
                }
              }
              return Effect.succeed<ArtifactTreeNode>({ ...entry, path: fullPath });
            },
            // The gate bounds requests; at most `maxTreeReads` walks wait on it.
            { concurrency: 'unbounded' }
          );
        })
      );

    /**
     * The 413 a fresh walk under these limits would fail with, for a list
     * walked before, after `descent` reads to reach its tree.
     */
    const overLimits = (list: FilePathList, descent: number): ArtifactsError | null => {
      if (descent + list.treeReads > maxTreeReads) {
        return overBudget({ what: 'This file tree', amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' });
      }
      if (list.entries > maxEntries) {
        return overBudget({ what: 'This file tree', amount: `${maxEntries} entries`, option: 'maxEntries' });
      }
      return list.folderLevels > maxDepth ? overBudget({ what: 'Listing file paths', amount: `${maxDepth} folder levels`, option: 'maxDepth' }) : null;
    };

    return {
      readTree,
      walk,
      overLimits,
      treeReads: () => reads.size,
      spend: (count: number) => {
        priorReads += count;
      },
      /** What listing this tree needed (prior listing pages plus walked folders), without the `descent` reads to reach it. */
      needed: (descent: number) => ({ entries, treeReads: (overReads ? maxTreeReads + 1 : priorReads + reads.size) - descent, folderLevels }),
    };
  };

  const getFileTree: ArtifactsEffectClient['getFileTree'] = (
    namespace,
    repo,
    target,
    opts
  ) =>
    withKnownOptions('getFileTree', opts, FILE_TREE_KEYS, () =>
      Effect.suspend(() => {
        const run = startWalk(namespace, repo, opts, false);
        return resolveTreeTarget(namespace, repo, target, 'getFileTree', run.readTree).pipe(
          Effect.flatMap(({ treeHash, prefix }) => run.walk(treeHash, prefix, 0))
        );
      })
    );

  /**
   * `listFilePaths` here: the tree's list from the cache, else paged from
   * Artifacts' tree listing (1,000 entries per read) where the transport has
   * one and the target is a ref, else walked one folder per read. A cached
   * list answers only within the caller's limits, with the 413 a walk would
   * give otherwise. A list past a limit is kept too, so the next call within
   * it fails at once instead of reading thousands of folders again.
   */
  const listFilePathsHere = (namespace: string, repo: string, target: TreeTarget, opts: FileTreeOptions | undefined) =>
    Effect.suspend(() => {
      const run = startWalk(namespace, repo, opts, true);
      return resolveTreeTarget(namespace, repo, target, 'listFilePaths', run.readTree).pipe(
        Effect.flatMap(({ treeHash, prefix, commit }) => {
          const under = (paths: ReadonlyArray<string>) => (prefix ? paths.map((path) => `${prefix}/${path}`) : [...paths]);
          // The cache keeps each tree's own walk; this request's way down to it counts here.
          const descent = run.treeReads();
          const cached = objects.get('paths', namespace, repo, treeHash);
          const over = cached && run.overLimits(cached, descent);
          if (over) {
            return Effect.fail(over);
          }
          if (cached?.paths) {
            return Effect.succeed(under(cached.paths));
          }
          const listed =
            listTreeFiles && commit !== undefined
              ? Effect.tryPromise({
                  try: (signal) =>
                    listTreeFiles(
                      namespace,
                      repo,
                      {
                        ref: commit,
                        path: prefix,
                        maxDepth: opts?.maxDepth ?? DEFAULT_TREE_MAX_DEPTH,
                        maxEntries: opts?.maxEntries ?? DEFAULT_TREE_MAX_ENTRIES,
                        maxReads: (opts?.maxTreeReads ?? DEFAULT_TREE_MAX_TREE_READS) - descent,
                      },
                      (attempt) => Effect.runPromise(withReadRetries(Effect.tryPromise({ try: attempt, catch: toArtifactsError })), { signal }),
                      signal
                    ),
                  catch: toArtifactsError,
                })
              : Effect.succeed({ list: null, treeReads: 0 });
          const walkTree = (cache: ObjectCacheWriter) =>
            run.walk(treeHash, '', 0).pipe(
              Effect.map((nodes) => {
                const paths = collectFilePaths(nodes);
                cache.put('paths', namespace, repo, treeHash, { paths, ...run.needed(descent) });
                return under(paths);
              }),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error.status === 413) {
                    cache.put('paths', namespace, repo, treeHash, { paths: null, ...run.needed(descent) });
                  }
                })
              )
            );
          return objects.within((cache) =>
            listed.pipe(
              Effect.flatMap((result) => {
                if (result.list) {
                  cache.put('paths', namespace, repo, treeHash, result.list);
                  const overList = run.overLimits(result.list, descent);
                  if (overList) {
                    return Effect.fail(overList);
                  }
                  if (result.list.paths) {
                    return Effect.succeed(under(result.list.paths));
                  }
                } else {
                  run.spend(result.treeReads);
                }
                return walkTree(cache);
              })
            )
          );
        })
      );
    });

  /** Set once a proxy answers that it has no paths route (an older handler): this client walks from then on. */
  let pathsRouteMissing = false;

  const listFilePaths: ArtifactsEffectClient['listFilePaths'] = (
    namespace,
    repo,
    target = {},
    opts
  ) =>
    withKnownOptions('listFilePaths', opts, FILE_TREE_KEYS, () => {
      const wrong = typeof target === 'string' ? null : treeTargetError(target, 'listFilePaths');
      if (wrong) {
        return Effect.fail(wrong);
      }
      if (transport.direct || pathsRouteMissing) {
        return listFilePathsHere(namespace, repo, target, opts);
      }
      return requestEffect<unknown>({
        method: 'GET',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, SDK_REFS_ACTION, SDK_PATHS_RESOURCE]),
        query: filePathsQuery(target, opts ?? {}),
      }).pipe(
        Effect.flatMap(({ data }) =>
          Array.isArray(data) && data.every((path) => typeof path === 'string')
            ? Effect.succeed<ReadonlyArray<string>>(data)
            : Effect.fail(new ArtifactsError('The Artifacts proxy sent a file list the SDK could not read', { status: 0 }))
        ),
        Effect.catch((error) => {
          // Today's handlers answer 400 for a route they do not know. A 404 can be a
          // server without SDK routes, or a missing repo or ref, so only a walk
          // that succeeds says the route is missing.
          if (error.status === 400 && error.message.startsWith(UNKNOWN_PROXY_ROUTE)) {
            pathsRouteMissing = true;
            return listFilePathsHere(namespace, repo, target, opts);
          }
          if (error.status !== 404) {
            return Effect.fail(error);
          }
          return listFilePathsHere(namespace, repo, target, opts).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                pathsRouteMissing = true;
              })
            )
          );
        })
      );
    });

  /**
   * The diff's object reads: trees from the cache, and a blob read only up to
   * `cap + 1` (not at all when its length is known to be more). Blobs over the
   * cap stay out of the cache; a cached one costs no download.
   */
  const diffReader = (namespace: string, repo: string): DiffReader => ({
    tree: (treeHash) => getTreeByHash(namespace, repo, treeHash),
    blob: (hash, cap) =>
      Effect.suspend(() => {
        const cached = objects.get('blob', namespace, repo, hash);
        const capped = cached
          ? Effect.succeed({ bytes: cached.byteLength > cap ? null : cached, read: 0 })
          : requestCapped({ path: artifactsPath(['namespaces', namespace, 'repos', repo, 'blob', hash]) }, cap);
        return objects.within((cache) =>
          capped.pipe(
            Effect.tap(({ bytes }) =>
              Effect.sync(() => {
                if (bytes) {
                  cache.put('blob', namespace, repo, hash, bytes);
                }
              })
            )
          )
        );
      }),
    concurrency,
  });

  const getCommitDiff: ArtifactsEffectClient['getCommitDiff'] = (
    namespace,
    repo,
    commitHash,
    opts
  ) =>
    Effect.gen(function* () {
      yield* knownOptions('getCommitDiff', opts, DIFF_KEYS);
      const hash = yield* refResolver.resolve(namespace, repo, commitHash, 'getCommitDiff', { hash: 'Read a branch tip with listCommits({ ref, limit: 1 }) and pass its hash.' });
      const commit = yield* getCommit(namespace, repo, hash);
      const parentHash = commit.parents[0] ?? null;
      // A shallow import (template `depth`) lists a parent it does not store.
      const parent = parentHash
        ? yield* getCommit(namespace, repo, parentHash).pipe(
            Effect.catchTag('ArtifactsNotFoundError', () => Effect.succeed(null))
          )
        : null;
      const diff = yield* diffTrees(diffReader(namespace, repo), parent?.treeHash ?? null, commit.treeHash, opts);
      return { commit, parent, parentMissing: parentHash !== null && parent === null, ...diff };
    });

  const compareCommits: ArtifactsEffectClient['compareCommits'] = (
    namespace,
    repo,
    baseHash,
    headHash,
    opts
  ) =>
    Effect.gen(function* () {
      yield* knownOptions('compareCommits', opts, DIFF_KEYS);
      const instead = 'To compare branches or tags, use compareBranches(base, head).';
      const baseFull = yield* refResolver.resolve(namespace, repo, baseHash, 'compareCommits', { hash: instead });
      const headFull = yield* refResolver.resolve(namespace, repo, headHash, 'compareCommits', { hash: instead });
      const [base, head] = yield* Effect.all([
        getCommit(namespace, repo, baseFull),
        getCommit(namespace, repo, headFull),
      ]);
      const diff = yield* diffTrees(diffReader(namespace, repo), base.treeHash, head.treeHash, opts);
      return { base, head, ...diff };
    });

  /** One `log` page per ref, no longer than `maxCommits`: resolves the tip and warms the commit cache along first parents. */
  const resolveTip = (namespace: string, repo: string, ref: string, maxCommits: number) =>
    refResolver.resolve(namespace, repo, ref, 'compareBranches', 'log').pipe(
      Effect.flatMap((resolved) => listCommits(namespace, repo, { ref: resolved, limit: Math.max(1, Math.min(MERGE_BASE_LOG_PAGE, maxCommits)) })),
      Effect.flatMap(({ items }) =>
        items[0]
          ? Effect.succeed(items[0])
          : Effect.fail(new ArtifactsRefNotFoundError(`Ref "${ref}" not found`))
      )
    );

  const compareBranches: ArtifactsEffectClient['compareBranches'] = (namespace, repo, baseRef, headRef, opts = {}) =>
    Effect.gen(function* () {
      yield* knownOptions('compareBranches', opts, COMPARE_BRANCHES_KEYS);
      const maxCommits = opts.maxCommits ?? DEFAULT_MERGE_BASE_MAX_COMMITS;
      const [baseTip, headTip] = yield* Effect.all(
        [resolveTip(namespace, repo, baseRef, maxCommits), resolveTip(namespace, repo, headRef, maxCommits)],
        { concurrency: 2 }
      );

      // Same walk as `git merge-base`: newest first, each commit flagged with the
      // tips that reach it. A commit both reach is a candidate and its ancestors
      // are STALE; the walk ends when only STALE commits are queued and none
      // can still reach a HEAD-only commit. Commit times can be wrong, so a
      // candidate another candidate reaches is dropped.
      // Adapted from useref.dev (MIT) and git's paint_down_to_common; see THIRD_PARTY_NOTICES.md.
      const BASE = 1;
      const HEAD = 2;
      const BOTH = BASE | HEAD;
      const STALE = 4;
      const commits = new Map<string, ArtifactCommit>([
        [baseTip.hash, baseTip],
        [headTip.hash, headTip],
      ]);
      const flags = new Map<string, number>();
      const queue = new Set<string>();
      const mark = (hash: string, flag: number) => {
        const before = flags.get(hash) ?? 0;
        if ((before | flag) !== before) {
          flags.set(hash, before | flag);
          queue.add(hash);
        }
      };
      mark(baseTip.hash, BASE);
      mark(headTip.hash, HEAD);

      // Set when `maxCommits` cut the walk short: the answer would then be a guess.
      let cut = false;
      // A shallow import (template `depth`) lists parents it does not store.
      const readParents = (commit: ArtifactCommit, budget: number) =>
        Effect.forEach(
          commit.parents.filter((parent) => {
            if (commits.has(parent)) {
              return true;
            }
            if (budget <= 0) {
              cut = true;
              return false;
            }
            budget--;
            return true;
          }),
          (parent) => {
            const known = commits.get(parent);
            return known
              ? Effect.succeed(known)
              : getCommit(namespace, repo, parent).pipe(Effect.catchTag('ArtifactsNotFoundError', () => Effect.succeed(null)));
          },
          { concurrency }
        ).pipe(Effect.map((parents) => parents.filter((parent): parent is ArtifactCommit => parent !== null)));

      // The same tip is its own merge base: nothing to walk.
      const candidates: Array<ArtifactCommit> = baseTip.hash === headTip.hash ? [baseTip] : [];
      if (candidates.length > 0) {
        queue.clear();
      }
      // Every commit read counts, parents of wide merges included, not only the ones walked.
      let reads = commits.size;
      const hasFresh = () => [...queue].some((hash) => ((flags.get(hash) ?? 0) & STALE) === 0);
      // With wrong times, a HEAD-only commit can come off the queue before STALE
      // paint from a candidate reaches it, and only a queued commit can still
      // bring that paint. One that is already its ancestor cannot, so the walk
      // goes on until every queued commit is an ancestor of each lowest
      // HEAD-only commit; the HEAD-only commits above those follow.
      const headSettled = () => {
        const headOnly = new Set([...flags].flatMap(([hash, flag]) => ((flag & BOTH) === HEAD ? [hash] : [])));
        return [...headOnly].every((hash) => {
          const parents = commits.get(hash)?.parents ?? [];
          if (parents.some((parent) => headOnly.has(parent))) {
            return true;
          }
          const below = new Set<string>();
          const stack = [...parents];
          while (stack.length > 0) {
            const next = stack.pop() ?? '';
            if (!below.has(next)) {
              below.add(next);
              stack.push(...(commits.get(next)?.parents ?? []));
            }
          }
          return [...queue].every((queued) => below.has(queued));
        });
      };
      while (hasFresh() || !headSettled()) {
        if (reads >= maxCommits) {
          cut = true;
          break;
        }
        const hash = [...queue].reduce((newest, candidate) =>
          (commits.get(candidate)?.committedAt ?? '') > (commits.get(newest)?.committedAt ?? '') ? candidate : newest
        );
        queue.delete(hash);
        let flag = flags.get(hash) ?? 0;
        const commit = commits.get(hash);
        if (!commit) {
          continue;
        }
        if ((flag & BOTH) === BOTH && (flag & STALE) === 0) {
          candidates.push(commit);
          flag |= STALE;
        }
        const parents = yield* readParents(commit, maxCommits - reads);
        reads += commit.parents.filter((parent) => !commits.has(parent)).length;
        for (const parent of parents) {
          commits.set(parent.hash, parent);
          mark(parent.hash, flag);
        }
      }

      // With skewed commit times an older candidate can come off the queue
      // first. Drop every candidate that another candidate reaches.
      const reachable = new Set<string>();
      const pending = candidates.flatMap((candidate) => candidate.parents);
      while (candidates.length > 1 && pending.length > 0) {
        if (reads >= maxCommits) {
          cut = true;
          break;
        }
        const hash = pending.pop();
        if (hash === undefined || reachable.has(hash)) {
          continue;
        }
        reachable.add(hash);
        const commit = commits.get(hash) ?? (yield* getCommit(namespace, repo, hash).pipe(Effect.catchTag('ArtifactsNotFoundError', () => Effect.succeed(null))));
        if (!commit) {
          continue;
        }
        if (!commits.has(hash)) {
          reads++;
          commits.set(hash, commit);
        }
        pending.push(...commit.parents);
      }
      const mergeBase = candidates.find((candidate) => !reachable.has(candidate.hash));

      // Out of budget, the merge base and the commit list could be wrong; say so instead.
      if (cut) {
        return yield* Effect.fail(
          createArtifactsError(
            `Finding the merge base of "${baseRef}" and "${headRef}" needs more than ${maxCommits} commits (maxCommits); raise maxCommits to compare these refs`,
            422
          )
        );
      }
      if (!mergeBase) {
        return yield* Effect.fail(
          createArtifactsError(
            `"${baseRef}" and "${headRef}" share no commit within ${maxCommits} commits`,
            422
          )
        );
      }
      const onlyHead = oldestFirst(
        [...flags].flatMap(([hash, flag]) => {
          const commit = (flag & BOTH) === HEAD ? commits.get(hash) : undefined;
          return commit ? [commit] : [];
        })
      );
      const diff = yield* diffTrees(diffReader(namespace, repo), mergeBase.treeHash, headTip.treeHash, opts);
      return {
        base: mergeBase,
        head: headTip,
        mergeBase,
        baseTip,
        commits: onlyHead,
        ...diff,
      };
    });

  /** The entries of the directory at `segments` in a tree, or why there is none: no such path, or a file there. */
  const entriesAt = (
    namespace: string,
    repo: string,
    treeHash: string,
    segments: ReadonlyArray<string>
  ): Effect.Effect<{ entries: ReadonlyArray<ArtifactTreeEntry>; missing?: 'path' | 'file' }, ArtifactsError> =>
    walkToDir(namespace, repo, treeHash, segments).pipe(
      Effect.flatMap((dir) =>
        dir.missing
          ? Effect.succeed({ entries: [], missing: dir.missing })
          : getTreeByHash(namespace, repo, dir.hash).pipe(Effect.map((entries) => ({ entries })))
      )
    );

  const lastChanges: ArtifactsEffectClient['lastChanges'] = (namespace, repo, ref, dirPath, opts = {}) =>
    Effect.gen(function* () {
      yield* knownOptions('lastChanges', opts, LAST_CHANGES_KEYS);
      const maxCommits = opts.maxCommits ?? DEFAULT_LAST_CHANGES_MAX_COMMITS;
      if (maxCommits < 1) {
        // No commit read leaves every entry unresolved with nothing pending: an empty answer that is not one.
        return yield* Effect.fail(createArtifactsError('lastChanges: `maxCommits` must be a whole number of at least 1', 400));
      }
      const maxTreeReads = opts.maxTreeReads ?? DEFAULT_LAST_CHANGES_MAX_TREE_READS;
      // `''`, `'.'`, `'/'` and `'./src/'` all mean what they say.
      const segments = normalizeDirSegments(dirPath);
      // Each commit reads one tree per directory level, at most.
      const readsPerCommit = segments.length + 1;
      // No prototype, so an entry named `__proto__` or `constructor` is just a name.
      const entries: Record<string, ArtifactCommit> = {};
      Object.setPrototypeOf(entries, null);
      const path = segments.join('/');
      let pending: Set<string> | undefined;
      let newer: { commit: ArtifactCommit; names: Map<string, string> } | undefined;
      let commitsRead = 0;
      let window = LAST_CHANGES_FIRST_WINDOW;
      // After the first window, read on from the tip it found, so a push mid-walk does not shift the offsets.
      let at = yield* refResolver.resolve(namespace, repo, ref, 'lastChanges', 'log');

      while (commitsRead < maxCommits && pending?.size !== 0) {
        const affordable = Math.floor((maxTreeReads - commitsRead * readsPerCommit) / readsPerCommit);
        const limit = Math.min(window, maxCommits - commitsRead, affordable);
        window = Math.min(window * 2, LAST_CHANGES_WINDOW);
        if (limit < 1) {
          if (commitsRead === 0) {
            // Not even the tip's folder fits: an empty answer would read as "nothing to show".
            return yield* Effect.fail(overBudget({ what: `lastChanges of "${path}"`, amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' }));
          }
          break;
        }
        const page = yield* listCommits(namespace, repo, { ref: at, offset: commitsRead, limit });
        const tip = page.items[0];
        if (commitsRead === 0 && !tip) {
          return yield* Effect.fail(
            at === undefined ? createArtifactsError(`Repo "${repo}" has no commits`, 404) : new ArtifactsRefNotFoundError(`Ref "${ref}" not found`)
          );
        }
        if (commitsRead === 0 && tip) {
          at = tip.hash;
        }
        const trees = yield* Effect.forEach(page.items, (commit) => entriesAt(namespace, repo, commit.treeHash, segments), {
          concurrency,
        });
        // Older commits may predate the folder; at the tip it must be there.
        const atTip = commitsRead === 0 ? trees[0] : undefined;
        if (atTip?.missing === 'file') {
          return yield* Effect.fail(createArtifactsError(`lastChanges: "${path}" is a file at "${ref}", not a folder`, 400));
        }
        if (atTip?.missing === 'path') {
          return yield* Effect.fail(createArtifactsError(`Folder "${path}" not found at "${ref}"`, 404));
        }
        commitsRead += page.items.length;
        // Two name maps at a time, not one per commit in the window.
        page.items.forEach((commit, index) => {
          const names = namesOf(trees[index]?.entries ?? []);
          if (!newer) {
            pending = new Set(names.keys());
          } else if (pending) {
            for (const name of pending) {
              if (names.get(name) !== newer.names.get(name)) {
                entries[name] = newer.commit;
                pending.delete(name);
              }
            }
          }
          newer = { commit, names };
        });
        if (!page.hasMore) {
          // The oldest commit we can read (the root, or the cut of a shallow
          // import): whatever is still pending was added there.
          if (newer && pending) {
            for (const name of pending) {
              entries[name] = newer.commit;
            }
            pending.clear();
          }
          break;
        }
      }
      return {
        ref,
        path,
        entries,
        pending: [...(pending ?? [])].sort(),
        commitsRead,
      };
    });

  const allowTemplateUrl = options.allowTemplateUrl;

  // A template the app owns can carry its own keys (`id`, `name`); only an old name of ours fails.
  const createFromTemplate: ArtifactsEffectClient['createFromTemplate'] = (namespace, repo, params) =>
    withKnownOptions('createFromTemplate', params, IMPORT_REPO_KEYS, () => {
      if (!allowTemplateUrl && transport.direct) {
        return Effect.fail(createArtifactsError(TEMPLATE_NEEDS_ALLOW_LIST, 400));
      }
      if (!allowTemplateUrl) {
        return requestEffect<CreateFromTemplateResult>({
          method: 'POST',
          path: artifactsPath(['namespaces', namespace, 'repos', repo, SDK_REFS_ACTION, SDK_FROM_TEMPLATE_RESOURCE]),
          body: { url: params.url, branch: params.branch, depth: params.depth, read_only: params.readOnly },
        }).pipe(Effect.map((res) => res.data));
      }
      return Effect.gen(function* () {
        const template = yield* Effect.try({
          try: () => parseArtifactsTemplate(params, { hosts: allowTemplateUrl.hosts }),
          catch: toArtifactsError,
        });
        // The name must be free before the import, so a repo found after a
        // timeout is not one that was already there. A busy 409 (an import into
        // it is already running) fails at once, as `still_importing`.
        const before = yield* Effect.result(requestEffect<ArtifactRepo>({ method: 'GET', path: artifactsPath(['namespaces', namespace, 'repos', repo]) }, { waitWhileBusy: false }));
        if (before._tag === 'Success') {
          return yield* Effect.fail(
            createArtifactsError(`Repository "${repo}" already exists`, 409, [{ code: 10_201, message: 'Repository already exists' }])
          );
        }
        if (!before.failure.isNotFound) {
          return yield* Effect.fail(before.failure);
        }
        // Import blocks until it is done. A plain 409 means the name is taken; a
        // busy 409 means an import into it is already running (`error.isBusy`).
        const imported = yield* Effect.result(
          importRepo(namespace, repo, { url: template.url, branch: template.branch, depth: template.depth, readOnly: params.readOnly })
        );
        let info: ArtifactRepo;
        if (imported._tag === 'Failure') {
          const error = imported.failure;
          // A gateway timeout or dropped connection can come back while the import
          // still finishes. Look for the repo (reads wait out "busy") before failing.
          const mayHaveRun = error.status === 0 || error.status === 502 || error.status === 504;
          if (!mayHaveRun || error.name === 'AbortError') {
            return yield* Effect.fail(error);
          }
          const found = yield* Effect.result(getRepo(namespace, repo));
          if (found._tag === 'Failure') {
            return yield* Effect.fail(error);
          }
          // A free name and a matching source cannot prove who won the race.
          info = found.success;
          if (!isImportOf(info.source, template.url)) {
            return yield* Effect.fail(createArtifactsError(
              `Repository "${repo}" now exists with a different source`, 409, [{ code: 10_201, message: 'Repository already exists' }]
            ));
          }
        } else {
          info = yield* getRepo(namespace, repo);
        }
        const confirmed = imported._tag === 'Success';
        const conflict = () => createArtifactsError(
          `Repository "${repo}" does not match the requested import`, 409, [{ code: 10_201, message: 'Conflicting import' }]
        );
        if (info.name !== repo || info.read_only !== (params.readOnly ?? false) ||
          (imported._tag === 'Success' && imported.success.id !== info.id)) {
          return yield* Effect.fail(conflict());
        }
        // The real branch comes from git HEAD. Stored metadata can be 'main'
        // even for an import whose actual default is 'master'.
        const refs = yield* Effect.result(listRefs(namespace, repo));
        const observed = refs._tag === 'Success' ? refs.success : undefined;
        if (!confirmed && template.branch && observed && observed.defaultBranch !== template.branch) {
          return yield* Effect.fail(conflict());
        }
        const empty = observed && !observed.defaultBranch && !observed.branches.length && !observed.tags.length;
        return {
          repo: info, defaultBranch: observed?.defaultBranch ?? null, template,
          outcome: confirmed ? 'confirmed' as const : 'unconfirmed' as const,
          refsStatus: !observed ? 'unavailable' as const : empty ? 'empty' as const : 'available' as const,
        };
      });
    }, { dataObject: true });

  return {
    clearObjectCache: () => {
      objects.forget();
    },
    forgetRefs: (namespace, repo) => {
      objects.forgetRefs(namespace, repo);
    },
    listNamespaces,
    createNamespace,
    getNamespace,
    deleteNamespace,
    listRepos,
    listReposAcross,
    createRepo,
    getRepo,
    deleteRepo,
    forkRepo,
    importRepo,
    listRefs,
    listCommits,
    getCommit,
    getTree,
    getBlobBytes,
    getBlob,
    getFileText,
    getRawFile,
    getRawFileUrl,
    listTokens,
    createToken,
    revokeToken,
    getFile,
    getFileTree,
    listFilePaths,
    getCommitDiff,
    compareCommits,
    compareBranches,
    lastChanges,
    createFromTemplate,
  };
}

/**
 * Layer that builds `ArtifactsService` from `ArtifactsTransportService`.
 */
export const makeArtifactsLayer = (options?: ArtifactsEngineOptions) =>
  Layer.effect(
    ArtifactsService,
    Effect.map(ArtifactsTransportService, (transport) =>
      makeArtifactsEffectClient(transport, options)
    )
  );

export const makeTransportLayer = (transport: ArtifactsTransport) =>
  Layer.succeed(ArtifactsTransportService, transport);

export const makeProxyTransportLayer = (options: ProxyTransportOptions) =>
  Layer.succeed(ArtifactsTransportService, createProxyTransport(options));
