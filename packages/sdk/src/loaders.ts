import type { ArtifactsClient } from './client.js';
import { ArtifactsError, ArtifactsIsDirectoryError, ArtifactsNotFoundError, ArtifactsRefNotFoundError, createArtifactsError, overMaxBytes } from './errors.js';
import { DEFAULT_DIFF_MAX_CHANGED_PATHS, DIFF_LIST_FOUND_PAST_WALK_CAPS } from './options.js';
import type { InternalDiffOptions } from './options.js';
import { DEFAULT_NAMESPACE } from './routes.js';
import type {
  ArtifactCommit,
  ArtifactCommitDiff,
  ArtifactCompareDiff,
  ArtifactFileResult,
  CompareBranchesOptions,
  DiffOptions,
  ArtifactRefs,
  ArtifactRepo,
  ArtifactTreeEntry,
  DiffFileStatus,
  FileTreeOptions,
  ListReposAcrossParams,
  PaginatedResult,
  ReposAcrossPage,
} from './types.js';

const FULL_HASH_RE = /^[0-9a-f]{40}$/i;
const QUALIFIED_REF_RE = /^refs\/(heads|tags)\/(.+)$/;
const DEFAULT_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One read. `signal` cancels it: the call rejects with an `AbortError`, as
 * `fetch` does. Every call reads again, `refs/heads/…` and `refs/tags/…`
 * included; only objects stored under a hash (commits, folders, file bytes)
 * come from the client's cache.
 */
export type ArtifactsLoader<T, Args> = (args: Args, options?: { signal?: AbortSignal }) => Promise<T>;

/** A repo. An empty `namespace` means the loaders' `namespace`, else the proxy's default namespace. */
export interface ArtifactsRepoTarget {
  namespace: string;
  repo: string;
}

/** A repo at a branch, tag or commit hash. `ref: ''` is the default branch. */
export interface ArtifactsRefArgs extends ArtifactsRepoTarget {
  ref: string;
}

/** A folder or file, from the repo root. `path: ''` is the root folder. */
export interface ArtifactsPathArgs extends ArtifactsRefArgs {
  path: string;
}

/** A commit, by hash. */
export interface ArtifactsCommitArgs extends ArtifactsRepoTarget {
  hash: string;
}

/** Two revisions to compare. `mode` defaults to `'branch'` (three-dot merge-base diff). */
export interface ArtifactsCompareArgs extends ArtifactsRepoTarget {
  /** Base branch, tag, or commit hash. Empty string for the default branch. */
  base: string;
  /** Head branch, tag, or commit hash. Empty string for the default branch. */
  head: string;
  /**
   * `'branch'` (default): three-dot (`base...head`) pull-request style diff
   * from the merge base, with `commits` only on `head`. `'commit'`: two-dot
   * (`base..head`) direct tree diff between the two revisions.
   */
  mode?: 'branch' | 'commit' | undefined;
}

/** Where a page starts: `offset` rows already loaded, or the `cursor` the last page returned. */
export interface ArtifactsPageArgs {
  offset: number;
  cursor?: string | undefined;
}

/** The namespaces to list. Empty means the loaders' `namespace`, else the proxy's default namespace. */
export interface ArtifactsReposArgs {
  namespaces: ReadonlyArray<string>;
  /** Matched against names, descriptions and namespaces, ignoring case, before paging. Empty or omitted for the list. */
  query?: string | undefined;
}

export interface ArtifactsRepoSearchArgs extends ArtifactsReposArgs {
  /** Matched against names, descriptions and namespaces, ignoring case, before paging. */
  query: string;
}

/** A repo in a `repos` page: with its `namespace`, except in the default namespace. */
export type ArtifactLoadedRepo = ArtifactRepo & { readonly namespace?: string };

/** A file read by the `file` loader. */
export interface ArtifactLoadedFile extends ArtifactFileResult {
  /** The resolved commit hash, so the file and its `url` stay on one revision. */
  readonly ref: string;
  /** A URL for the raw bytes at that commit, for `<img src>` and downloads. Left out on transports with none. */
  readonly url?: string;
}

/** A file one commit touched: path and status only. */
export interface ArtifactChangedFile {
  readonly path: string;
  /** The old path of a renamed file. */
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
}

/** A commit and the files it touched, against its first parent. */
export interface ArtifactCommitDetail {
  readonly commit: ArtifactCommit;
  /** The first parent; `null` for a root commit. */
  readonly parent: { readonly hash: string } | null;
  /**
   * The touched files. Past the diff's tree-read or changed-path budget, the
   * ones found by then, with `truncated`.
   */
  readonly files?: ReadonlyArray<ArtifactChangedFile>;
  /** More files changed than `files` lists. */
  readonly truncated?: boolean;
  /** How many changed files `files` leaves out. Left out when `truncated` and the count is not known. */
  readonly omittedFiles?: number;
  /** The parent is not stored (a shallow import), so `files` lists every file as added. */
  readonly parentMissing?: boolean;
}

/**
 * A compare from the `compare` loader: the client's `compareBranches` result
 * in `'branch'` mode, its `compareCommits` result (without the three fields
 * below) in `'commit'` mode.
 */
export interface ArtifactLoadedCompare extends ArtifactCompareDiff {
  /** The newest commit both reach (`git merge-base`), also `base`. */
  readonly mergeBase?: ArtifactCommit;
  /** The commit `base` names. */
  readonly baseTip?: ArtifactCommit;
  /** Commits only on head, oldest first. */
  readonly commits?: ReadonlyArray<ArtifactCommit>;
}

/**
 * Read-only loaders shaped for the Kumo Artifacts block: spread them onto it
 * (`<Artifacts {...loaders} />`) or call them from your own UI. Results leave
 * out optional fields that have no value.
 */
export interface ArtifactsLoaders {
  /**
   * One page of repos, each with its `namespace` (left out for the default
   * namespace). Pass a non-empty `query` to search across the scope before
   * paging, with `totalCount`. Page with `cursor`; `offset` is not read. When
   * every namespace in scope fails, rejects with the most telling error (a
   * 401/403, else a 404). When some fail the page carries `partial: true`
   * without error details. Retry without a cursor to include those scopes.
   */
  repos: ArtifactsLoader<PaginatedResult<ArtifactLoadedRepo>, ArtifactsReposArgs & ArtifactsPageArgs>;
  /** One page of matching repos, with `totalCount`. `hasMore` only when another match exists. Fails like `repos`. */
  searchRepos: ArtifactsLoader<PaginatedResult<ArtifactLoadedRepo>, ArtifactsRepoSearchArgs & ArtifactsPageArgs>;
  repo: ArtifactsLoader<ArtifactRepo, ArtifactsRepoTarget>;
  /** Branches, tags and the real default branch; `defaultBranch: null` and no refs for an empty repo. */
  refs: ArtifactsLoader<ArtifactRefs, ArtifactsRepoTarget>;
  /**
   * The entries of one folder. `[]` for an empty repo. Rejects with
   * `ArtifactsRefNotFoundError` for a ref a repo with commits does not have.
   */
  tree: ArtifactsLoader<ReadonlyArray<ArtifactTreeEntry>, ArtifactsPathArgs>;
  /**
   * One file's text, or `''` with `isBinary`, at the ref resolved to a commit
   * hash. A path that is a folder (`''` is the root) rejects with
   * `ArtifactsIsDirectoryError`; a file over `maxBytes` (4 MiB by default)
   * with a 413.
   */
  file: ArtifactsLoader<ArtifactLoadedFile, ArtifactsPathArgs>;
  /**
   * Every file path at a ref, or a 413 past the walk's limits (never a
   * partial list). `[]` for an empty repo. Through a proxy the list is one
   * request after the ref lookup; `options.paths` sets the limits.
   */
  paths: ArtifactsLoader<ReadonlyArray<string>, ArtifactsRefArgs>;
  /**
   * One page of history, newest first. Page with `offset`, and the first
   * page's head hash as `ref`. A ref the repo does not have rejects with
   * `ArtifactsRefNotFoundError` at any `offset`.
   */
  commits: ArtifactsLoader<PaginatedResult<ArtifactCommit>, ArtifactsRefArgs & ArtifactsPageArgs>;
  /** A commit and the paths it changed, without file contents. */
  commit: ArtifactsLoader<ArtifactCommitDetail, ArtifactsCommitArgs>;
  /**
   * What a commit changed against its first parent, with both files' text
   * and a unified `patch` per file, as `getCommitDiff` returns it.
   * `options.diff` sets the limits; past `maxFiles`, `truncated` and
   * `omittedFiles`; past `maxTreeReads` or `maxChangedPaths`, a 413.
   */
  commitDiff: ArtifactsLoader<ArtifactCommitDiff, ArtifactsCommitArgs>;
  /**
   * `base` against `head`. `'branch'` mode (the default) diffs from the merge
   * base (`compareBranches`) and lists the commits only on `head`; `'commit'`
   * diffs the two revisions directly (`compareCommits`). Both sides are read
   * fresh, as for `tree`: one the repo does not have rejects with
   * `ArtifactsRefNotFoundError`. In `'branch'` mode, revisions with no shared
   * commit, or a merge base past `maxCommits`, reject with a 422.
   * `options.diff` sets the limits.
   */
  compare: ArtifactsLoader<ArtifactLoadedCompare, ArtifactsCompareArgs>;
}

export interface ArtifactsLoadersOptions {
  /** Used when a call passes `namespace: ''` or `namespaces: []`. Without it, the proxy's default namespace. */
  namespace?: string;
  /** The biggest file `file` reads whole; past it, a 413. Defaults to 4 MiB, as for `useFile`. */
  maxBytes?: number;
  /** Limits for `paths`, as for `listFilePaths`. */
  paths?: FileTreeOptions;
  /** Limits for `commitDiff` and `compare`, as for `compareBranches` (`maxCommits` for a branch compare only). */
  diff?: CompareBranchesOptions;
}

type CallOptions = { signal?: AbortSignal } | undefined;

/** Only `signal`, so a caller's extra keys never reach the client (which rejects them). */
function call(options: CallOptions): { signal?: AbortSignal } {
  return options?.signal ? { signal: options.signal } : {};
}

function isRepoEmpty(refs: ArtifactRefs): boolean {
  return refs.defaultBranch === null && refs.branches.length === 0 && refs.tags.length === 0;
}

function lastSegment(path: string) {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop() ?? '';
  return { parent: parts.join('/'), name };
}

/** A page from `listReposAcross`, with no `namespace` on default-namespace rows and no empty optional fields. */
function toRepoPage(page: ReposAcrossPage): PaginatedResult<ArtifactLoadedRepo> {
  const items = page.items.map((item): ArtifactLoadedRepo => {
    if (item.namespace !== DEFAULT_NAMESPACE) {
      return item;
    }
    const { namespace: _default, ...repo } = item;
    return repo;
  });
  return {
    items,
    hasMore: page.hasMore,
    ...(page.partial && { partial: true }),
    ...(page.cursor !== undefined && { cursor: page.cursor }),
    ...(page.totalCount !== undefined && { totalCount: page.totalCount }),
  };
}

/**
 * Creates read-only loaders on `client`: names and arguments as the Kumo
 * Artifacts block takes them. Each call reads again (so the block's refresh
 * and retry work); nothing is shared with the React hooks' store.
 *
 * ```ts
 * const loaders = createArtifactsLoaders(createArtifactsClient(), { namespace: 'acme' });
 * <Artifacts {...loaders} />
 * ```
 */
export function createArtifactsLoaders(client: ArtifactsClient, options: ArtifactsLoadersOptions = {}): ArtifactsLoaders {
  const namespaceOf = (namespace: string) => namespace || options.namespace || DEFAULT_NAMESPACE;
  const scopeOf = (namespaces: ReadonlyArray<string>) =>
    namespaces.length > 0 ? namespaces.map(namespaceOf) : [namespaceOf('')];

  const maxBytes = options.maxBytes ?? DEFAULT_FILE_MAX_BYTES;
  const { maxCommits: _branchesOnly, ...diffLimits }: CompareBranchesOptions = options.diff ?? {};

  /**
   * The commit a ref names, from a fresh ref list, or `null` once it says the
   * repo has no commits at all. A missing ref keeps the envelope of the
   * upstream 404 (`cause`) that led here.
   */
  const tipFromRefs = async (namespace: string, repo: string, ref: string, opts: CallOptions, cause?: ArtifactsError): Promise<string | null> => {
    const refs = await client.listRefs(namespace, repo, call(opts));
    if (isRepoEmpty(refs)) {
      return null;
    }
    const qualified = QUALIFIED_REF_RE.exec(ref);
    const found = qualified
      ? (qualified[1] === 'heads' ? refs.branches : refs.tags).find((entry) => entry.name === qualified[2])
      : ref
        ? (refs.tags.find((entry) => entry.name === ref) ?? refs.branches.find((entry) => entry.name === ref))
        : refs.branches.find((entry) => entry.name === refs.defaultBranch);
    if (found) {
      return found.hash;
    }
    throw new ArtifactsRefNotFoundError(`Ref "${ref || 'HEAD'}" not found in repo "${repo}"`, cause?.errors, cause?.retryAfterSeconds);
  };

  /**
   * The ref as a commit hash, read fresh: a hash is checked, a short name read
   * with a one-commit `log`, and `refs/heads/…` or `refs/tags/…` from the ref
   * list (the client would reuse a list up to 30 s old). When `log` finds
   * nothing, the refs tell an empty repo (`null`) from a missing ref.
   */
  const resolveCommit = async (namespace: string, repo: string, ref: string, opts: CallOptions): Promise<string | null> => {
    if (QUALIFIED_REF_RE.test(ref)) {
      return tipFromRefs(namespace, repo, ref, opts);
    }
    let notFound: ArtifactsError | undefined;
    try {
      if (FULL_HASH_RE.test(ref)) {
        return (await client.getCommit(namespace, repo, ref, call(opts))).hash;
      }
      const tip = (await client.listCommits(namespace, repo, ref ? { ref, limit: 1 } : { limit: 1 }, call(opts))).items[0];
      if (tip) {
        return tip.hash;
      }
    } catch (error: unknown) {
      // A binding's `log` can answer 404 for an unknown ref; the refs say which 404 it is.
      if (!(error instanceof ArtifactsNotFoundError) || error instanceof ArtifactsRefNotFoundError) {
        throw error;
      }
      notFound = error;
    }
    return tipFromRefs(namespace, repo, ref, opts, notFound);
  };

  const listRepos: ArtifactsLoaders['repos'] = async ({ namespaces, query, cursor }, opts) => {
    const search = query?.trim();
    const params: ListReposAcrossParams = {};
    if (search) {
      params.search = search;
    }
    if (cursor) {
      params.cursor = cursor;
    }
    return toRepoPage(await client.listReposAcross(scopeOf(namespaces), params, call(opts)));
  };

  return {
    repos: listRepos,

    searchRepos: listRepos,

    repo: ({ namespace, repo }, opts) => client.getRepo(namespaceOf(namespace), repo, call(opts)),

    refs: ({ namespace, repo }, opts) => client.listRefs(namespaceOf(namespace), repo, call(opts)),

    tree: async ({ namespace, repo, ref, path }, opts) => {
      const ns = namespaceOf(namespace);
      const hash = await resolveCommit(ns, repo, ref, opts);
      return hash === null ? [] : client.getTree(ns, repo, { ref: hash, path }, call(opts));
    },

    paths: async ({ namespace, repo, ref }, opts) => {
      const ns = namespaceOf(namespace);
      const hash = await resolveCommit(ns, repo, ref, opts);
      return hash === null ? [] : client.listFilePaths(ns, repo, { ref: hash }, { ...options.paths, ...call(opts) });
    },

    file: async ({ namespace, repo, ref, path }, opts) => {
      const ns = namespaceOf(namespace);
      const hash = await resolveCommit(ns, repo, ref, opts);
      if (hash === null) {
        throw new ArtifactsNotFoundError(`File "${path}" not found: repo "${repo}" has no commits`);
      }
      const { parent, name } = lastSegment(path);
      if (!name) {
        throw new ArtifactsIsDirectoryError(`"${path}" is the root folder at "${ref || 'HEAD'}", not a file`);
      }
      let file: ArtifactFileResult;
      try {
        file = await client.getFile(ns, repo, { ref: hash, path, maxBytes }, call(opts));
      } catch (error: unknown) {
        if (options.maxBytes === undefined && error instanceof ArtifactsError && error.message === overMaxBytes(maxBytes).message) {
          throw createArtifactsError('The file loader reads at most 4 MiB by default; pass maxBytes to createArtifactsLoaders to read more', 413);
        }
        if (!(error instanceof ArtifactsNotFoundError)) {
          throw error;
        }
        const entries = await client.getTree(ns, repo, { ref: hash, path: parent }, call(opts)).catch((treeError: unknown) => {
          // Only an abort outranks the file's own 404; a missing parent folder is that 404.
          if (opts?.signal?.aborted) {
            throw treeError;
          }
          return [];
        });
        if (entries.some((entry) => entry.name === name && entry.type === 'tree')) {
          throw new ArtifactsIsDirectoryError(`"${path}" is a folder at "${ref || 'HEAD'}", not a file`, error.errors, error.retryAfterSeconds);
        }
        throw error;
      }
      const url = client.getRawFileUrl(ns, repo, { ref: hash, path });
      return url === null ? file : { ...file, url };
    },

    commits: async ({ namespace, repo, ref, offset }, opts) => {
      const ns = namespaceOf(namespace);
      const at = QUALIFIED_REF_RE.test(ref) ? await tipFromRefs(ns, repo, ref, opts) : ref;
      if (at === null) {
        return { items: [], hasMore: false };
      }
      let page: PaginatedResult<ArtifactCommit> | undefined;
      let notFound: ArtifactsError | undefined;
      try {
        page = await client.listCommits(ns, repo, at ? { ref: at, offset } : { offset }, call(opts));
      } catch (error: unknown) {
        if (!(error instanceof ArtifactsNotFoundError) || error instanceof ArtifactsRefNotFoundError) {
          throw error;
        }
        notFound = error;
      }
      // Past the end of a hash's history is just an empty page.
      if (page && (page.items.length > 0 || (offset > 0 && FULL_HASH_RE.test(at)))) {
        return page;
      }
      // Any other empty page is an empty repo, past the end of a ref's history, or a ref the repo does not have (which rejects).
      await tipFromRefs(ns, repo, at, opts, notFound);
      return page ?? { items: [], hasMore: false };
    },

    commit: async ({ namespace, repo, hash }, opts) => {
      // Paths and status only: no blob reads, and every changed file the walk finds.
      const limits: DiffOptions & InternalDiffOptions = {
        maxFiles: DEFAULT_DIFF_MAX_CHANGED_PATHS,
        maxBlobBytes: 0,
        [DIFF_LIST_FOUND_PAST_WALK_CAPS]: true,
      };
      const diff = await client.getCommitDiff(namespaceOf(namespace), repo, hash, { ...limits, ...call(opts) });
      const first = diff.commit.parents[0];
      const detail: ArtifactCommitDetail = {
        commit: diff.commit,
        parent: first ? { hash: first } : null,
        files: diff.files.map(({ path, oldPath, status }) => (oldPath === undefined ? { path, status } : { path, oldPath, status })),
        truncated: diff.truncated,
        parentMissing: diff.parentMissing,
      };
      // Truncated with none counted as left out: folders went unread, so the count is not known.
      return diff.truncated && diff.omittedFiles === 0 ? detail : { ...detail, omittedFiles: diff.omittedFiles };
    },

    commitDiff: ({ namespace, repo, hash }, opts) => client.getCommitDiff(namespaceOf(namespace), repo, hash, { ...diffLimits, ...call(opts) }),

    compare: async ({ namespace, repo, base, head, mode }, opts) => {
      const ns = namespaceOf(namespace);
      // Resolved here so names are read fresh and fail as in `tree`; the compare then runs on the hashes.
      const [from, to] = await Promise.all([resolveCommit(ns, repo, base, opts), resolveCommit(ns, repo, head, opts)]);
      if (from === null || to === null) {
        throw new ArtifactsNotFoundError(`Nothing to compare: repo "${repo}" has no commits`);
      }
      return mode === 'commit'
        ? client.compareCommits(ns, repo, from, to, { ...diffLimits, ...call(opts) })
        : client.compareBranches(ns, repo, from, to, { ...options.diff, ...call(opts) });
    },
  };
}
