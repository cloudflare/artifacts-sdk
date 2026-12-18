/**
 * Wire and derived types for the Cloudflare Artifacts API.
 *
 * Wire shapes match the Cloudflare v4 REST API at
 * `/accounts/{account_id}/artifacts/namespaces/{namespace}/...`.
 */
import type { ArtifactsError } from './errors.js';

/**
 * The values Artifacts sends today. Open (`string & {}`), like
 * `ArtifactRepoStatus` and `TokenState`: Artifacts may add one, so handle a
 * value you don't know (show it as is) instead of assuming the list is complete.
 */
export type ArtifactJurisdiction = 'unrestricted' | 'eu' | 'us' | 'fedramp' | (string & {});

export interface ArtifactNamespace {
  readonly namespace: string;
  readonly jurisdiction?: ArtifactJurisdiction;
  readonly repo_count?: number;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface ListNamespacesParams {
  /** Page size, a whole number of at least 1 (else 400). Defaults to 50. */
  limit?: number;
  cursor?: string;
}

export interface CreateNamespaceParams {
  namespace: string;
  jurisdiction?: ArtifactJurisdiction;
}

/**
 * Where a repo is in its life: `ready`, or still being made by an import or a
 * fork. Open (`string & {}`): Artifacts may add a status, so treat one you
 * don't know as "not ready yet" rather than failing:
 *
 * ```ts
 * const label = repo.status === 'ready' || repo.status === undefined ? 'Ready' : `Busy (${repo.status})`;
 * ```
 */
export type ArtifactRepoStatus = 'ready' | 'importing' | 'forking' | (string & {});

export interface ArtifactRepo {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /**
   * Stored metadata, not a resolvable ref: an imported repo can report `main`
   * while its git `HEAD` is `master`. Use `refs().defaultBranch` for the real
   * default branch, or list commits without a `ref`.
   */
  readonly default_branch: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_push_at: string | null;
  readonly source: string | null;
  readonly read_only: boolean;
  readonly remote: string;
  /** Sent by the repo list only. */
  readonly status?: ArtifactRepoStatus;
}

export type RepoSortField = 'created_at' | 'updated_at' | 'last_push_at' | 'name';
export type SortDirection = 'asc' | 'desc';

export interface ListReposParams {
  /** Page size, a whole number from 1 to 200 (else 400). Defaults to 50. */
  limit?: number;
  cursor?: string;
  /**
   * Trims the query and matches repo names and descriptions case-insensitively
   * (`listReposAcross` over two or more namespaces also matches a namespace's
   * name, never `_default`'s, and lists every repo in it). Both the REST and Workers
   * binding transports scan the namespace page by page (at most 5,000 repos:
   * 1 request per 200 repos on REST, 1 per 100 on a binding) so description
   * matching, `totalCount` and `hasMore` run before paging; namespaces past
   * 5,000 repos fail with 413.
   */
  search?: string;
  /** Field to order by. Defaults to `'created_at'`. */
  sort?: RepoSortField;
  /** Sort order. Defaults to `'asc'` (A–Z) when `sort` is `'name'`, and `'desc'` (newest first) for every other sort. */
  direction?: SortDirection;
}

/**
 * Which namespaces `listReposAcross` reads: these names, or `'all'` for every
 * namespace the caller can list (`GET /namespaces`; through
 * `createArtifactsHandler` that needs `filterNamespaces` or `allowAccountRoutes`).
 */
export type NamespaceScope = ReadonlyArray<string> | 'all';

export interface ListReposAcrossParams extends ListReposParams {
  /**
   * Most namespaces one listing reads. Defaults to 20. Each page costs one
   * request per namespace that still has repos, so past this the call fails
   * with 413: show a namespace picker instead. `'all'` skips namespaces whose
   * `repo_count` is 0.
   */
  maxNamespaces?: number;
}

/** A repo in a cross-namespace list, with the namespace it lives in. */
export interface ArtifactRepoListItem extends ArtifactRepo {
  readonly namespace: string;
}

/** A namespace whose repos are missing from a cross-namespace page, and why. */
export interface NamespaceListError {
  readonly namespace: string;
  readonly error: ArtifactsError;
}

/**
 * One page of repos from several namespaces, in one order. A namespace that
 * fails (403, 404, 5xx) is left out and named in `errors`, on this page and the
 * ones after; the call rejects only when every namespace fails, with a 401 or
 * 403 if one failed that way, else a 404, else the first error.
 */
export interface ReposAcrossPage extends PaginatedResult<ArtifactRepoListItem> {
  /** The namespaces this listing reads, sorted; `'all'` resolved on the first page. */
  readonly namespaces: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<NamespaceListError>;
}

export interface CreateRepoParams {
  name: string;
  description?: string | null;
  /** Stored `default_branch` metadata for the empty repo. Defaults to `main`. */
  defaultBranch?: string;
  readOnly?: boolean;
  /** @deprecated Now `readOnly`; the SDK fails with 400 if you pass this. */
  read_only?: never;
  /** @deprecated Now `defaultBranch`; the SDK fails with 400 if you pass this. */
  default_branch?: never;
}

/** The REST bodies of create, fork and import (snake_case). The SDK params above are camelCase. */
export interface CreateRepoWire {
  name: string;
  description?: string | null;
  default_branch?: string;
  read_only?: boolean;
}

export interface ForkRepoWire {
  name: string;
  description?: string;
  read_only?: boolean;
  default_branch_only?: boolean;
}

export interface ImportRepoWire {
  url: string;
  branch?: string;
  depth?: number;
  read_only?: boolean;
}

export interface CreateRepoResult {
  id: string;
  name: string;
  description: string | null;
  default_branch: string;
  remote: string;
  /**
   * One-time git write token for the new repo, valid 24 hours. Missing through
   * `createArtifactsHandler` unless it sets `returnRepoTokens`.
   */
  token?: string;
}

export interface ForkRepoParams {
  /** Name of the new repo, in the same namespace. */
  name: string;
  description?: string;
  readOnly?: boolean;
  /** Artifacts currently copies every branch and tag; this flag has no effect yet. */
  defaultBranchOnly?: boolean;
  /** @deprecated Now `readOnly`; the SDK fails with 400 if you pass this. */
  read_only?: never;
  /** @deprecated Now `defaultBranchOnly`; the SDK fails with 400 if you pass this. */
  default_branch_only?: never;
}

export interface ForkRepoResult extends CreateRepoResult {
  /** Objects copied. The REST API sends it; the Workers binding does not. */
  objects?: number;
}

export interface ImportRepoParams {
  /** Public `https://` git remote. */
  url: string;
  branch?: string;
  /** Shallow-clone depth. Needed for remotes over the 40 MB import limit. */
  depth?: number;
  readOnly?: boolean;
  /** @deprecated Now `readOnly`; the SDK fails with 400 if you pass this. */
  read_only?: never;
}

/**
 * A repo to start from, imported into a new Artifacts repo by
 * `createFromTemplate`. The SDK keeps no template lists: type your own
 * list with this, and check user input with `parseArtifactsTemplate`.
 */
export interface ArtifactsTemplate {
  /** Public `https://` git remote. Imports over 40 MB need `depth`. */
  url: string;
  /** Branch to import. Defaults to the remote's default branch. */
  branch?: string;
  /** Shallow import depth. `1` gives one commit with no history. */
  depth?: number;
}

/** A file at a ref, for `getFile`, `getFileText` and `getRawFile`. */
export interface FileReadParams {
  /** The forms of `ListCommitsParams.ref`; `HEAD` or `''` is the default branch. */
  ref: string;
  path: string;
  /**
   * The most bytes to read. A bigger file fails with a 413 and is never read
   * whole, so a repo's huge file cannot fill a preview's or a shared server's
   * memory. No limit by default.
   */
  maxBytes?: number;
}

/** For `getBlob` and `getBlobBytes`. */
export interface BlobReadOptions {
  /** The most bytes to read: a bigger blob fails with a 413 and is never read whole. No limit by default. */
  maxBytes?: number;
}

export interface AllowTemplateUrlOptions {
  /**
   * Exact host names a URL may use, such as `['github.com']`. No wildcards;
   * URLs with credentials or a port are refused.
   */
  hosts: ReadonlyArray<string>;
}

export interface CreateFromTemplateParams extends ArtifactsTemplate {
  readOnly?: boolean;
  /** @deprecated Now `readOnly`; the SDK fails with 400 if you pass this. */
  read_only?: never;
}

export interface CreateFromTemplateResult {
  /** Only 'confirmed' proves the import was acknowledged. Older proxies omit this. */
  outcome?: 'confirmed' | 'unconfirmed';
  /** A failed ref read is different from an empty repo. Older proxies omit this. */
  refsStatus?: 'available' | 'empty' | 'unavailable';
  repo: ArtifactRepo;
  /**
   * The branch git `HEAD` points to after the import, from `refs()`. Use it,
   * not `repo.default_branch`: an import of a `master` repo stores `main`.
   * `null` for an empty repo, or when reading the branches failed after the
   * import worked: open the repo and let `useRefs` read them.
   */
  defaultBranch: string | null;
  /** The requested template, after `parseArtifactsTemplate`. */
  template: ArtifactsTemplate;
}

export interface DeleteResult {
  id: string;
}

export type TokenScope = 'read' | 'write';
/**
 * Open (`string & {}`): Artifacts may add a state. Only `active` tokens work
 * with git, so check `state === 'active'` rather than listing the others.
 */
export type TokenState = 'active' | 'expired' | 'revoked' | (string & {});

export interface ArtifactToken {
  readonly id: string;
  readonly scope: TokenScope;
  readonly state: TokenState;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface ListTokensParams {
  /** Which tokens to list. Defaults to `active`. */
  state?: 'active' | 'expired' | 'revoked' | 'all';
  /** 1-based. Defaults to 1. */
  page?: number;
  /** Defaults to 30, at most 100. */
  perPage?: number;
}

export interface CreateTokenParams {
  repo: string;
  /** Required: `read` for clones and fetches, `write` to push. */
  scope: TokenScope;
  /**
   * Lifetime in whole seconds, 60 to 31,536,000. Defaults to 3,600 (1 hour).
   * Over 30 days needs `allowLongTtl`, so milliseconds passed by mistake fail.
   * Artifacts checks access only when it issues a token, so keep it short and
   * revoke tokens when you remove someone.
   */
  ttlSeconds?: number;
  /** Allow a `ttlSeconds` over 30 days (2,592,000). */
  allowLongTtl?: boolean;
  /** @deprecated Now `ttlSeconds`; the SDK fails with 400 if you pass this. */
  ttl?: never;
}

/** The REST body of `POST …/tokens`. */
export interface CreateTokenWire {
  repo: string;
  scope?: TokenScope;
  ttl?: number;
}

export interface CreateTokenResult {
  id: string;
  /** One-time plaintext token. */
  plaintext: string;
  scope: TokenScope;
  expires_at: string;
}

/** The secret a created token carries on the wire: `token`, deprecated `plaintext`, or both. */
export type CreatedTokenSecret =
  | { token: string; plaintext?: string }
  | { token?: string; plaintext: string };

/** The REST answer to `POST …/tokens`: `token`, deprecated `plaintext`, or both. */
export type CreateTokenResultWire = Omit<CreateTokenResult, 'plaintext'> & CreatedTokenSecret;

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface ArtifactCommit {
  readonly hash: string;
  readonly treeHash: string;
  readonly message: string;
  readonly author: GitIdentity;
  readonly committer: GitIdentity;
  readonly parents: ReadonlyArray<string>;
  /** ISO 8601 (UTC), like every other SDK timestamp. Always a valid date. */
  readonly authoredAt: string;
  /** ISO 8601 (UTC). Always a valid date. */
  readonly committedAt: string;
}

/** A commit as the Artifacts API sends it: timestamps are Unix epoch seconds. */
export interface ArtifactCommitWire extends Omit<ArtifactCommit, 'authoredAt' | 'committedAt'> {
  authoredAt: number;
  committedAt: number;
}

export interface ListCommitsParams {
  /**
   * A branch (`main`), tag, or commit hash. Omit it, or pass `HEAD`, for the
   * repo's real default branch (git `HEAD`). A short name is read as git
   * does, a tag first. Qualified `refs/heads/…` and `refs/tags/…` (and `HEAD`
   * on file reads) are read at the tip hash the repo's ref list advertises,
   * and a short hash expands from commits this client has read (else 400),
   * since Artifacts resolves none of these. Branch and `HEAD` reads use the
   * tip from the last refs read, at most 30 s old; refresh the repo after a
   * push (`client.forgetRefs`, or invalidate `artifactsTags.repo`). An unknown
   * branch returns no commits rather than an error, as the API does.
   */
  ref?: string;
  limit?: number;
  offset?: number;
}

export interface ArtifactRef {
  /** Short name (`main`, `feature/x`, `v1.0`), the form every Artifacts route resolves. */
  readonly name: string;
  /** Commit hash. Annotated tags are peeled to the commit they point at. */
  readonly hash: string;
}

/**
 * Branches and tags of a repo, read on the server from Artifacts' ref list
 * (or git `info/refs` where it has none) and served to browsers by the SDK's
 * `/_sdk/refs` route.
 */
export interface ArtifactRefs {
  /**
   * The branch git `HEAD` points to: the real default branch. Unlike
   * `ArtifactRepo.default_branch`, it always resolves. `null` for an empty repo.
   */
  readonly defaultBranch: string | null;
  /** In git ref order (sorted by name). */
  readonly branches: ReadonlyArray<ArtifactRef>;
  readonly tags: ReadonlyArray<ArtifactRef>;
}

export type TreeEntryType = 'tree' | 'blob' | 'symlink' | 'gitlink' | 'exec';

export interface ArtifactTreeEntry {
  readonly name: string;
  readonly mode: string;
  readonly hash: string;
  readonly type: TreeEntryType;
}

/** A folder identified by a ref and optional path from the repo root. */
export interface TreeRefParams {
  /** Branch, tag, commit hash, or `''` / `'HEAD'` for the default branch. */
  ref?: string;
  /** Folder path relative to the repo root. Omit or pass `''` for the root. */
  path?: string;
}

/** Either a 40-character tree hash or a `{ ref, path? }` folder location. */
export type TreeTarget = string | TreeRefParams;

/**
 * Recursive file tree node built by the SDK for file-explorer UIs.
 */
export interface ArtifactTreeNode extends ArtifactTreeEntry {
  /** Full path relative to the repository root (e.g. "src/index.ts"). */
  readonly path: string;
  readonly children?: ReadonlyArray<ArtifactTreeNode>;
}

/**
 * One side of a file: a File-like object with `name` and `contents`, plus an
 * optional `cacheKey` and `lang`.
 */
export interface ArtifactFileContents {
  /** File path relative to repo root. */
  readonly name: string;
  /** Decoded UTF-8 contents. */
  readonly contents: string;
  /** Immutable Git blob SHA or ref:path key, for caching rendered output. */
  readonly cacheKey?: string;
  /** Optional explicit language hint for syntax highlighting. */
  readonly lang?: string;
}

/**
 * Structured code selection extracted from a file (a line range picked in a
 * code viewer) for attaching to AI agent prompts or review comments.
 */
export interface ArtifactCodeSelection {
  readonly namespace: string;
  readonly repo: string;
  readonly revision: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  /**
   * Compact citation string (e.g. `src/pricing.ts:L12-L20@a1b2c3d`). A path
   * with a quote, backslash or control character is quoted as in a patch header.
   */
  readonly citation: string;
}

export interface ArtifactFileResult {
  readonly path: string;
  readonly ref: string;
  /** The file as `{ name, contents, cacheKey }`. */
  readonly file: ArtifactFileContents;
  /** True when the payload appears to contain binary bytes. */
  readonly isBinary: boolean;
  /** Approximate UTF-8 byte length. */
  readonly size: number;
  /** Line count (0 for empty files). */
  readonly lineCount: number;
}

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/**
 * - `text`: contents and patch are filled in.
 * - `binary`: binary bytes, or a submodule (gitlink); no contents.
 * - `too_large`: over `maxBlobBytes`, or past the diff's `maxTotalBytes`; no contents.
 */
export type DiffFileKind = 'text' | 'binary' | 'too_large';

/** Limits for `getCommitDiff`, `compareCommits` and `compareBranches`. */
export interface DiffOptions {
  /** Files with contents, in path order. Defaults to 300. Later files go to `omittedFiles`. */
  maxFiles?: number;
  /** A side larger than this is `too_large`. Defaults to 512 KiB. */
  maxBlobBytes?: number;
  /**
   * Bytes of the files the diff shows (text or binary). A file over
   * `maxBlobBytes` uses none of it, so big assets do not crowd out small
   * files. A file that does not fit in what is left is `too_large` and spends
   * the rest. Defaults to 8 MiB.
   */
  maxTotalBytes?: number;
  /**
   * Changed files found while walking the trees, before `maxFiles` picks the
   * ones with contents. Defaults to 20,000. A diff with more fails with 413, so
   * a repo that shares one folder in many places cannot fill memory.
   */
  maxChangedPaths?: number;
  /**
   * Tree reads (cached or not) for finding the changed files, across every
   * directory level. Defaults to 2,000. A diff that needs more fails with 413,
   * so a repo built to fan out cannot make thousands of requests.
   */
  maxTreeReads?: number;
}

/**
 * Limits for `getFileTree` (`repo.fileTree`) and `listFilePaths`
 * (`repo.filePaths`). They read the whole tree up front, so for a file
 * browser on a big repo read one folder at a time with `useTree` instead.
 * Through a proxy, `listFilePaths` sends them to the handler, which lists
 * with the lower of each and its own caps (`maxDepth` 64, `maxTreeReads`
 * 5,000, `maxEntries` 200,000); without them it uses its caps.
 */
export interface FileTreeOptions {
  /** Directory levels to expand. Defaults to 64. `getFileTree` leaves deeper folders unexpanded; `listFilePaths` fails with 413 past this so it never returns a silently incomplete list. */
  maxDepth?: number;
  /**
   * Upstream reads, cached or not. `getFileTree` reads each distinct folder
   * once per call; `listFilePaths` on a binding or API token reads 1,000
   * entries a page from Artifacts' tree listing (plus the folders on the way
   * to `path`), and one folder a read where Artifacts has no listing.
   * Defaults to 1,000. A bigger tree fails with 413; on REST each read counts against both
   * the Artifacts control-plane limit (2,000 requests / 10 s per namespace) and
   * the Cloudflare API gateway's global limit (about 1,200 / 5 minutes; see
   * https://developers.cloudflare.com/artifacts/platform/limits/ and
   * https://developers.cloudflare.com/fundamentals/api/reference/limits/).
   * At most `concurrency` reads are in flight at once.
   */
  maxTreeReads?: number;
  /**
   * Nodes in the result, counting a shared subtree each time it appears.
   * Defaults to 50,000. A bigger tree fails with 413; pass a lower `maxDepth`
   * or a higher limit.
   */
  maxEntries?: number;
}

/**
 * Single file diff produced by `getCommitDiff` / `compareCommits`: a standard
 * unified `patch`, plus both sides in full as `oldFile` / `newFile`, so a
 * renderer can use either.
 */
export interface ArtifactDiffFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
  readonly oldHash: string | null;
  readonly newHash: string | null;
  /**
   * Git file modes (`100644`, `100755` executable, `120000` symlink), `null` on
   * the missing side. A mode-only change (`chmod +x`) is `modified` with
   * `oldHash === newHash` and no hunks.
   */
  readonly oldMode: string | null;
  readonly newMode: string | null;
  readonly oldFile: ArtifactFileContents;
  readonly newFile: ArtifactFileContents;
  readonly kind: DiffFileKind;
  /** Same as `kind === 'binary'`. */
  readonly isBinary: boolean;
  /**
   * True when the changed part of the file (between the first and last
   * changed line) spans more than 2,500 lines across both sides. Line matching
   * would cost too much there, so the whole span shows as deleted and added,
   * unchanged lines included, and `additions` / `deletions` count them. Show
   * it as an approximate diff, or render the two files with your own diff.
   */
  readonly approximate: boolean;
  readonly additions: number;
  readonly deletions: number;
  /** Standard unified diff patch string. */
  readonly patch: string;
}

export interface ArtifactCommitDiff {
  readonly commit: ArtifactCommit;
  /** `null` for a root commit, or when `parentMissing`. */
  readonly parent: ArtifactCommit | null;
  /**
   * The commit names a parent the repo does not store: the oldest commit of a
   * shallow import (a template with `depth`). Its files are diffed against an
   * empty tree, so every file shows as added; say so in the UI.
   */
  readonly parentMissing: boolean;
  readonly files: ReadonlyArray<ArtifactDiffFile>;
  /** True when `maxFiles` left changed files out. `too_large` files still count as listed. */
  readonly truncated: boolean;
  /** Changed files left out by `maxFiles` (for "N more files not shown"). */
  readonly omittedFiles: number;
  /** Over the listed files only. */
  readonly stats: {
    readonly filesChanged: number;
    readonly additions: number;
    readonly deletions: number;
  };
}

export interface ArtifactCompareDiff {
  readonly base: ArtifactCommit;
  readonly head: ArtifactCommit;
  readonly files: ReadonlyArray<ArtifactDiffFile>;
  /** True when `maxFiles` left changed files out. */
  readonly truncated: boolean;
  readonly omittedFiles: number;
  /** Over the listed files only. */
  readonly stats: {
    readonly filesChanged: number;
    readonly additions: number;
    readonly deletions: number;
  };
}

export interface CompareBranchesOptions extends DiffOptions {
  /**
   * Most commits to read while looking for the merge base and the commits only
   * on head, every parent of a merge included. Defaults to 1,000. Each one not
   * already cached costs a request, so keep it low on REST. When the walk needs
   * more, the call fails with 422 naming `maxCommits`, rather than answer with a
   * merge base or commit list it could not check.
   */
  maxCommits?: number;
}

/**
 * A pull-request style compare: the diff from the merge base to `head`, so work
 * that landed on the base branch later does not show up as reverted.
 */
export interface ArtifactBranchCompare extends ArtifactCompareDiff {
  /** The newest commit both branches reach (`git merge-base`). Also `base`. */
  readonly mergeBase: ArtifactCommit;
  /** Tip of the base ref. */
  readonly baseTip: ArtifactCommit;
  /** Commits only on head, oldest first: each after its parents, whatever the commit times say. */
  readonly commits: ReadonlyArray<ArtifactCommit>;
}

export interface LastChangesOptions {
  /**
   * Hard cap on commits read, newest first: at least 1, defaults to 100. History is read
   * in windows of 4, 8, 16, 32, then 40 commits, stopping once every entry is
   * found; each window costs one `log` request plus a tree read per commit and
   * directory level that changed;
   * unchanged trees come from the cache. On REST that counts against the
   * account rate limit, so prefer a binding or proxy and keep the cap low.
   */
  maxCommits?: number;
  /**
   * Hard cap on tree reads (cached or not), one per directory level per commit.
   * Defaults to 1,000. The walk stops before a window that would pass it, and
   * the entries it did not reach stay in `pending`.
   */
  maxTreeReads?: number;
}

/** The commit that last changed each entry of one directory, along first parents. */
export interface ArtifactLastChanges {
  readonly ref: string;
  /** Directory path, `''` for the root. */
  readonly path: string;
  /**
   * Entry name -> the newest commit that changed it. A plain map with no
   * prototype: read it with `entries[name]`, `Object.keys`, or `Object.entries`.
   */
  readonly entries: Readonly<Record<string, ArtifactCommit>>;
  /** Entries not resolved within `maxCommits` or `maxTreeReads`: older than the budget. */
  readonly pending: ReadonlyArray<string>;
  readonly commitsRead: number;
}

export interface PaginatedResult<T> {
  readonly items: ReadonlyArray<T>;
  readonly cursor?: string;
  readonly hasMore: boolean;
  readonly totalCount?: number;
  /** Some namespaces could not be read. Retry from the first page. */
  readonly partial?: boolean;
}

export interface CloudflareEnvelopeError {
  code: number;
  message: string;
}

export interface CloudflareEnvelope<T> {
  success: boolean;
  errors: Array<CloudflareEnvelopeError>;
  messages: Array<CloudflareEnvelopeError>;
  result: T;
  result_info?: {
    cursor?: string;
    count?: number;
    total_count?: number;
    has_more?: boolean;
    page?: number;
    per_page?: number;
  };
}
