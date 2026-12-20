import { checkAccess } from './access.js';
import { ArtifactsError, createArtifactsError } from './errors.js';
import { assertKnownOptions } from './options.js';
import { LIST_REFS_PAGE_SIZE, REFS_TOKEN_TTL_SECONDS, createRefsReader } from './refs.js';
import type { RefsPage, RefsPolicy } from './refs.js';
import {
  LIST_MAX_LIMIT,
  LIST_SCAN_MAX_REPOS,
  matchesRepoSearch,
  normalizeSearchTerm,
  pageRepoMatches,
  scanRepoPages,
} from './repo-search.js';
import { parseArtifactsRequest } from './routes.js';
import { readCreatedToken } from './transport.js';
import { withTreeListing } from './tree-listing.js';
import { TREE_LISTING_PAGE_SIZE, pagedTreeListing } from './tree-listing-pages.js';
import type { TreeListingPage } from './tree-listing-pages.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from './transport.js';
import type {
  ArtifactCommitWire,
  ArtifactRepo,
  ArtifactRepoStatus,
  ArtifactToken,
  ArtifactTreeEntry,
  CreateRepoWire,
  CreateRepoResult,
  CreatedTokenSecret,
  CreateTokenWire,
  ForkRepoWire,
  ImportRepoWire,
  RepoSortField,
  TokenScope,
} from './types.js';

/** Repo metadata as the binding returns it (camelCase). */
export interface ArtifactsBindingRepoInfo {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string | null;
  source: string | null;
  readOnly: boolean;
  /** Missing from the published list type, but sent. */
  remote?: string;
  status?: ArtifactRepoStatus;
}

export interface ArtifactsBindingCreateResult {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  remote: string;
  token: string;
}

/** The handle `env.ARTIFACTS.get(name)` returns. */
export interface ArtifactsWorkerRepo {
  info(): Promise<ArtifactsBindingRepoInfo>;
  createToken(
    scope?: TokenScope,
    ttl?: number
  ): Promise<{ id: string; scope: TokenScope; expiresAt: string } & CreatedTokenSecret>;
  listTokens(): Promise<{
    tokens: Array<{ id: string; scope: TokenScope; state: ArtifactToken['state']; createdAt: string; expiresAt: string }>;
    total: number;
  }>;
  revokeToken(tokenOrId: string): Promise<boolean>;
  readCommit(hash: string): Promise<ArtifactCommitWire | null>;
  readTree(hash: string): Promise<Array<ArtifactTreeEntry> | null>;
  readBlob(hash: string): Promise<Blob | null>;
  readFile(args: { ref: string; path: string }): Promise<Blob | null>;
  log(opts?: { ref?: string; limit?: number; offset?: number }): Promise<Array<ArtifactCommitWire>>;
  fork(
    name: string,
    opts?: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean }
  ): Promise<ArtifactsBindingCreateResult>;
  /**
   * Only the fields `refs()` reads. Optional: the local simulator's repo has
   * none, and a deploy without it throws; `refs()` then reads git `info/refs`.
   */
  listRefs?(opts?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    head: { target: string | null } | null;
    refs: Array<{ name: string; hash: string; peeledHash?: string }>;
    cursor?: string;
  }>;
  /**
   * Legacy alias for the recursive `readTree(opts)` overload. The SDK also
   * accepts hash-only handles and walks their folders individually.
   */
  readTreeAtPath?(opts: { ref?: string; path?: string; recursive?: boolean; limit?: number; maxDepth?: number; cursor?: string }): Promise<{
    truncated: boolean;
    entries: Array<{ path: string; type: ArtifactTreeEntry['type']; hash: string }>;
    cursor?: string;
  } | null>;
  [Symbol.dispose]?(): void;
}

/**
 * The `env.ARTIFACTS` Workers binding. It is an RPC object bound to one
 * namespace, not a `Fetcher`. Matches the `Artifacts` type that
 * `wrangler types` generates.
 */
export interface ArtifactsWorkerBinding {
  create(
    name: string,
    opts?: { readOnly?: boolean; description?: string; setDefaultBranch?: string }
  ): Promise<ArtifactsBindingCreateResult>;
  get(name: string): Promise<ArtifactsWorkerRepo>;
  list(opts?: { limit?: number; cursor?: string }): Promise<{
    repos: Array<ArtifactsBindingRepoInfo>;
    total: number;
    cursor?: string;
  }>;
  import(params: {
    source: { url: string; branch?: string; depth?: number };
    target: { name: string; opts?: { description?: string; readOnly?: boolean } };
  }): Promise<ArtifactsBindingCreateResult>;
  delete(name: string): Promise<boolean>;
}

export type ReadOnlyArtifactsWorkerRepo = Pick<ArtifactsWorkerRepo,
  'info' | 'readCommit' | 'readTree' | 'readBlob' | 'readFile' | 'log' | 'listRefs' | 'readTreeAtPath' | typeof Symbol.dispose
>;

/** A binding that can enumerate and open repos. No write or token methods required. */
export interface ReadOnlyArtifactsWorkerBinding extends Pick<ArtifactsWorkerBinding, 'list'> {
  get(name: string): Promise<ReadOnlyArtifactsWorkerRepo | null>;
}

export interface ReadOnlyBindingTransportOptions {
  namespaces: Record<string, ReadOnlyArtifactsWorkerBinding>;
}

export interface BindingTransportOptions extends RefsPolicy {
  /**
   * Bindings keyed by the namespace each one is bound to, as in the Worker's
   * config: `{ 'acme-agents': env.ARTIFACTS }`.
   */
  namespaces: Record<string, ArtifactsWorkerBinding>;
  /** Used only to read git `info/refs` for `refs()` where the binding has no `listRefs`. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * A deploy without the method called (an RPC stub has every method, so only
 * the call tells), or a rollout between versions.
 */
function isMethodMissing(error: unknown): boolean {
  return (
    (error instanceof TypeError && /does not implement the method/.test(error.message)) ||
    (typeof error === 'object' && error !== null && 'code' in error && error.code === 'UPSTREAM_UNAVAILABLE')
  );
}

// https://developers.cloudflare.com/artifacts/api/errors/ and docs/artifacts-api.md
const STATUS_BY_CODE = new Map([
  ['INVALID_INPUT', 400],
  ['INVALID_REPO_NAME', 400],
  ['INVALID_TTL', 400],
  ['INVALID_URL', 400],
  ['REMOTE_AUTH_REQUIRED', 422],
  ['NOT_FOUND', 404],
  ['ALREADY_EXISTS', 409],
  ['CREATE_IN_PROGRESS', 409],
  ['IMPORT_IN_PROGRESS', 409],
  ['FORK_IN_PROGRESS', 409],
  ['OPS_LIMIT_EXCEEDED', 429],
  ['STORAGE_LIMIT_EXCEEDED', 403],
  ['REPO_COUNT_LIMIT_EXCEEDED', 403],
  ['UPSTREAM_UNAVAILABLE', 502],
  ['MEMORY_LIMIT', 413],
  ['RATE_LIMITED', 429],
  ['INTERNAL_ERROR', 500],
]);

const BUSY_CODES = new Set(['IMPORT_IN_PROGRESS', 'FORK_IN_PROGRESS']);

const NUMERIC_BY_CODE = new Map([
  ['IMPORT_IN_PROGRESS', 10_302],
  ['FORK_IN_PROGRESS', 10_303],
  ['OPS_LIMIT_EXCEEDED', 10_307],
  ['STORAGE_LIMIT_EXCEEDED', 10_308],
  ['REPO_COUNT_LIMIT_EXCEEDED', 10_309],
  ['RATE_LIMITED', 10_403],
]);

function fail(status: number, message: string, code = 0): ArtifactsError {
  return createArtifactsError(message, status, [{ code, message }]);
}

/** The SDK's own errors as they are; anything a binding threw, through `fromBindingError`. */
function toTransportError(error: unknown): Error {
  if (error instanceof ArtifactsError) {return error;}
  const mapped = fromBindingError(error);
  // Direct server callers can inspect the binding's symbolic code and cause.
  // Neither belongs in a JSON response.
  Object.defineProperty(mapped, 'cause', { value: error });
  return mapped;
}

/** Binding errors carry a string `.code`; their `name` differs between remote and local bindings. */
function fromBindingError(cause: unknown): ArtifactsError {
  if (typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string') {
    const busy = BUSY_CODES.has(cause.code);
    const numeric = 'numericCode' in cause && typeof cause.numericCode === 'number' ? cause.numericCode : (NUMERIC_BY_CODE.get(cause.code) ?? 0);
    const message = cause instanceof Error ? cause.message : cause.code;
    const status = STATUS_BY_CODE.get(cause.code) ?? 500;
    // REST sends `Retry-After: 5` with these; the binding has no headers, so match it.
    return createArtifactsError(message, status, [{ code: numeric, message }], busy ? 5 : undefined);
  }
  return fail(500, cause instanceof Error ? cause.message : String(cause));
}

function toRepo(info: ArtifactsBindingRepoInfo): ArtifactRepo {
  const base: ArtifactRepo = {
    id: info.id,
    name: info.name,
    description: info.description,
    default_branch: info.defaultBranch,
    created_at: info.createdAt,
    updated_at: info.updatedAt,
    last_push_at: info.lastPushAt,
    source: info.source,
    read_only: info.readOnly,
    remote: info.remote ?? '',
  };
  return info.status ? { ...base, status: info.status } : base;
}

function toCreated(created: ArtifactsBindingCreateResult): CreateRepoResult {
  return {
    id: created.id,
    name: created.name,
    description: created.description,
    default_branch: created.defaultBranch,
    remote: created.remote,
    token: created.token,
  };
}

const SORT_KEYS: Record<RepoSortField, keyof ArtifactsBindingRepoInfo> = {
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  last_push_at: 'lastPushAt',
  name: 'name',
};

function queryString(query: TransportRequest['query'], key: string): string | undefined {
  const value = query?.[key];
  return value === undefined || value === '' ? undefined : String(value);
}

function queryNumber(query: TransportRequest['query'], key: string): number | undefined {
  const value = queryString(query, key);
  return value === undefined ? undefined : Number(value);
}

async function withRepo<R extends ReadOnlyArtifactsWorkerRepo, T>(
  binding: { get(name: string): Promise<R | null> },
  name: string,
  action: (repo: R) => Promise<T>
): Promise<T> {
  const repo = await binding.get(name);
  if (!repo) {throw fail(404, 'Repository not found', 10_200);}
  try {
    return await action(repo);
  } finally {
    repo[Symbol.dispose]?.();
  }
}

async function bytes(blob: Blob | null, what: string, req: TransportRequest): Promise<TransportResponse<unknown>> {
  if (!blob) {
    throw fail(404, `${what} not found`, 10_200);
  }
  const meta: Omit<TransportResponse, 'data'> = { contentType: blob.type || 'application/octet-stream' };
  // A binding answers a Blob, which has no ETag or name to send; a File knows when it changed.
  if ('lastModified' in blob && typeof blob.lastModified === 'number' && blob.lastModified > 0) {
    meta.lastModified = new Date(blob.lastModified).toUTCString();
  }
  if (req.responseType === 'stream') {
    return { ...meta, data: blob.stream(), contentLength: blob.size };
  }
  if (req.responseType === 'text') {
    return { ...meta, data: await blob.text() };
  }
  return { ...meta, data: new Uint8Array(await blob.arrayBuffer()) };
}

/** Like REST's `log`: at most 1,000 commits a page. */
const LOG_MAX_LIMIT = 1000;

async function listRepos(binding: ReadOnlyArtifactsWorkerBinding, req: TransportRequest): Promise<TransportResponse<unknown>> {
  const limit = queryNumber(req.query, 'limit');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT)) {
    throw fail(400, `limit must be a whole number from 1 to ${LIST_MAX_LIMIT}`, 10_100);
  }
  const search = normalizeSearchTerm(queryString(req.query, 'search'));
  const sort = queryString(req.query, 'sort');
  const direction = queryString(req.query, 'direction');

  if (!search && !sort && !direction) {
    const page = await binding.list({ limit, cursor: queryString(req.query, 'cursor') });
    return {
      data: page.repos.map(toRepo),
      resultInfo: { cursor: page.cursor, count: page.repos.length, total_count: page.total },
    };
  }

  // The binding cannot search or sort, so read every page and do it here:
  // case-insensitive name/description substring, newest first by default.
  // Bounded, so one search cannot read an unlimited namespace on every request.
  const all = await scanRepoPages(
    async (cursor) => {
      const page = await binding.list({ limit: 100, cursor });
      return { items: page.repos, cursor: page.cursor };
    },
    {
      signal: req.signal,
      overCapMessage: `Searching or sorting through a Workers binding reads at most ${LIST_SCAN_MAX_REPOS} repos; this namespace has more.`,
    }
  );

  const key = SORT_KEYS[(sort as RepoSortField | undefined) ?? 'created_at'] ?? 'createdAt';
  const sign = (direction ?? (sort === 'name' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  const matches = all.filter((repo) => !search || matchesRepoSearch(repo, search));
  matches.sort((a, b) => String(a[key] ?? '').localeCompare(String(b[key] ?? '')) * sign);
  return pageRepoMatches(matches.map(toRepo), limit, queryString(req.query, 'cursor'));
}

/** A page of tokens, the way REST pages them (`page`, `per_page` up to 100, 30 by default). */
export function pageOfTokens(tokens: Array<ArtifactToken>, req: TransportRequest): TransportResponse<unknown> {
  const page = Math.max(1, Math.floor(queryNumber(req.query, 'page') ?? 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(queryNumber(req.query, 'per_page') ?? 30)));
  const items = tokens.slice((page - 1) * perPage, page * perPage);
  return { data: items, resultInfo: { page, per_page: perPage, count: items.length, total_count: tokens.length } };
}

/**
 * Serves the REST routes the SDK uses from a Workers binding, in the REST
 * API's wire shapes, so the rest of the SDK works unchanged.
 *
 * Searching or sorting repo lists scans the namespace 100 repos per request,
 * capped at 5,000 repos (413 past the cap).
 */
export function createBindingTransport(options: BindingTransportOptions): ArtifactsTransport {
  assertKnownOptions('createBindingTransport', options, ['namespaces', 'fetch', 'refsFallback']);
  return bindingTransport(options, options.namespaces);
}

/** Explicitly restrict dispatch even when the supplied binding has write methods. */
export function createReadOnlyBindingTransport(options: ReadOnlyBindingTransportOptions): ArtifactsTransport {
  assertKnownOptions('createReadOnlyBindingTransport', options, ['namespaces']);
  return bindingTransport({ namespaces: options.namespaces, refsFallback: 'none' });
}

function bindingTransport(
  options: ReadOnlyBindingTransportOptions & RefsPolicy & { fetch?: typeof fetch },
  writable?: BindingTransportOptions['namespaces']
): ArtifactsTransport {
  function writableBinding(namespace: string): ArtifactsWorkerBinding {
    const binding = writable && Object.hasOwn(writable, namespace) && writable[namespace];
    if (!binding) {throw fail(403, 'This binding only permits repository reads');}
    return binding;
  }

  function bindingFor(namespace: string): ReadOnlyArtifactsWorkerBinding {
    // Own keys only: a namespace named `constructor` is not a binding.
    const binding = Object.hasOwn(options.namespaces, namespace) ? options.namespaces[namespace] : undefined;
    if (!binding) {
      throw fail(404, `No Artifacts binding is configured for namespace "${namespace}"`, 10_200);
    }
    return binding;
  }

  const readRefs = createRefsReader({
    refsFallback: options.refsFallback,
    listPage: (namespace, name, cursor) =>
      withRepo(bindingFor(namespace), name, async (repo): Promise<RefsPage | null> => {
        // The local simulator's repo is a plain object without it.
        if (typeof repo.listRefs !== 'function') {
          return null;
        }
        try {
          return await repo.listRefs(cursor === undefined ? { limit: LIST_REFS_PAGE_SIZE } : { limit: LIST_REFS_PAGE_SIZE, cursor });
        } catch (error) {
          if (isMethodMissing(error)) {
            return null;
          }
          throw error;
        }
      }),
    mint: (namespace, name) =>
      withRepo(writableBinding(namespace), name, async (repo) => {
        const [info, token] = await Promise.all([repo.info(), repo.createToken('read', REFS_TOKEN_TTL_SECONDS)]);
        return { remote: info.remote ?? '', token: readCreatedToken(token), expiresAt: token.expiresAt };
      }),
    fetch: options.fetch,
  });

  async function route(req: TransportRequest): Promise<TransportResponse<unknown>> {
    const parsed = parseArtifactsRequest(req);
    if (!('resource' in parsed)) {
      throw parsed;
    }
    if (!writable) {checkAccess('reader', parsed);}
    const { method } = parsed;
    const unknown = () => fail(404, `Unknown Artifacts route ${method} ${req.path}`);

    if (parsed.resource === 'namespaces') {
      if (method === 'GET') {
        const items = Object.keys(options.namespaces).map((ns) => ({ namespace: ns }));
        return { data: items, resultInfo: { count: items.length, total_count: items.length } };
      }
      throw fail(400, 'A Workers binding cannot create namespaces; use the REST API');
    }

    const { namespace } = parsed;
    const binding = bindingFor(namespace);

    switch (parsed.resource) {
      case 'namespace':
        if (method === 'GET') {
          return { data: { namespace } };
        }
        throw fail(400, 'A Workers binding cannot delete namespaces; use the REST API');
      case 'repos':
        if (method === 'GET') {
          return listRepos(binding, req);
        }
        {
          const body = req.body as CreateRepoWire;
          const created = await writableBinding(namespace).create(body.name, {
            description: body.description ?? undefined,
            readOnly: body.read_only,
            setDefaultBranch: body.default_branch,
          });
          return { data: toCreated(created) };
        }
      case 'repo': {
        if (method === 'GET') {
          return { data: toRepo(await withRepo(binding, parsed.repo, (repo) => repo.info())) };
        }
        // The binding returns a boolean; the REST API returns the deleted id.
        const { id } = await withRepo(binding, parsed.repo, (repo) => repo.info());
        await writableBinding(namespace).delete(parsed.repo);
        return { data: { id } };
      }
      case 'import': {
        const body = req.body as ImportRepoWire;
        const created = await writableBinding(namespace).import({
          source: { url: body.url, branch: body.branch, depth: body.depth },
          target: { name: parsed.repo, opts: { readOnly: body.read_only } },
        });
        return { data: toCreated(created) };
      }
      case 'refs':
        return { data: await readRefs(namespace, parsed.repo, req.signal, req.nativeRefsOnly) };
      // Proxy routes: a client on a binding walks the tree itself.
      case 'paths':
      case 'from-template':
        throw unknown();
      case 'fork':
        return withRepo(writableBinding(namespace), parsed.repo, async (repo) => {
          const body = req.body as ForkRepoWire;
          const forked = await repo.fork(body.name, {
            description: body.description,
            readOnly: body.read_only,
            defaultBranchOnly: body.default_branch_only,
          });
          return { data: toCreated(forked) };
        });
      case 'tokens': {
        if (parsed.repo !== undefined) {
          return withRepo(writableBinding(namespace), parsed.repo, async (repo) => {
            const state = queryString(req.query, 'state') ?? 'active';
            const { tokens } = await repo.listTokens();
            const matches: Array<ArtifactToken> = tokens
              .filter((token) => state === 'all' || token.state === state)
              .map((token) => ({
                id: token.id,
                scope: token.scope,
                state: token.state,
                created_at: token.createdAt,
                expires_at: token.expiresAt,
              }));
            return pageOfTokens(matches, req);
          });
        }
        const { tokenId } = parsed;
        if (tokenId === undefined) {
          const body = req.body as CreateTokenWire;
          const token = await withRepo(writableBinding(namespace), body.repo, (repo) => repo.createToken(body.scope, body.ttl));
          const plaintext = readCreatedToken(token);
          return {
            data: { id: token.id, plaintext, scope: token.scope, expires_at: token.expiresAt },
          };
        }
        const repoName = queryString(req.query, 'repo');
        if (!repoName) {
          throw fail(400, 'Revoking a token through a Workers binding needs the repo name', 10_100);
        }
        const revoked = await withRepo(writableBinding(namespace), repoName, (repo) => repo.revokeToken(tokenId));
        if (!revoked) {
          throw fail(404, 'Token not found', 10_200);
        }
        return { data: { id: tokenId } };
      }
      default:
        break;
    }

    return withRepo(binding, parsed.repo, async (repo): Promise<TransportResponse<unknown>> => {
      switch (parsed.resource) {
        case 'log': {
          // Like REST: `limit` 1–1000 and a whole `offset`, so one request cannot walk an unbounded history.
          const limit = queryNumber(req.query, 'limit');
          const offset = queryNumber(req.query, 'offset');
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > LOG_MAX_LIMIT)) {
            throw fail(400, `limit must be a whole number from 1 to ${LOG_MAX_LIMIT}`, 10_100);
          }
          if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
            throw fail(400, 'offset must be a whole number of at least 0', 10_100);
          }
          return { data: await repo.log({ ref: queryString(req.query, 'ref'), limit, offset }) };
        }
        case 'commit': {
          const commit = await repo.readCommit(parsed.hash);
          if (!commit) {throw fail(404, 'Commit not found', 10_200);}
          return { data: commit };
        }
        case 'tree': {
          const tree = await repo.readTree(parsed.hash);
          if (!tree) {throw fail(404, 'Tree not found', 10_200);}
          return { data: tree };
        }
        case 'blob':
          return bytes(await repo.readBlob(parsed.hash), 'Blob', req);
        case 'file':
          return bytes(
            await repo.readFile({ ref: queryString(req.query, 'ref') ?? '', path: queryString(req.query, 'path') ?? '' }),
            'File',
            req
          );
        case 'raw':
          return bytes(await repo.readFile({ ref: parsed.ref, path: parsed.filePath }), 'File', req);
        default:
          throw unknown();
      }
    });
  }

  return withTreeListing(
    {
      direct: true,
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        try {
          // SAFETY: each route returns the REST wire shape its caller asks for as T.
          return (await route(req)) as TransportResponse<T>;
        } catch (error) {
          throw toTransportError(error);
        }
      },
    },
    pagedTreeListing(async (namespace, name, { ref, path, maxDepth, cursor }) => {
      try {
        return await withRepo(bindingFor(namespace), name, async (repo): Promise<TreeListingPage | null> => {
          const opts = {
            ref, recursive: true, limit: TREE_LISTING_PAGE_SIZE, maxDepth,
            ...(path && { path }),
            ...(cursor !== undefined && { cursor }),
          };
          // Older RPC deployments expose a separate method. A missing RPC
          // can still look callable, so only suppress known rollout errors.
          if (typeof repo.readTreeAtPath === 'function') {
            try {
              const page = await repo.readTreeAtPath(opts);
              if (!page) {throw fail(404, 'Tree not found', 10_200);}
              return page;
            } catch (error) {
              if (!isMethodMissing(error)) {throw error;}
            }
          }
          if (typeof repo.readTree !== 'function') {return null;}
          // The generated binding overloads readTree. Keep the structural
          // hash-only interface assignable for adapters built before it.
          type ReadTree = (target: string | typeof opts) => Promise<Array<ArtifactTreeEntry> | TreeListingPage | null>;
          let listing;
          try {
            listing = await (repo.readTree as ReadTree)(opts);
          } catch (error) {
            if (isMethodMissing(error)) {return null;}
            throw error;
          }
          // Hash-only implementations can return their usual array or null
          // for an unknown hash. Verify by walking the already resolved tree.
          if (Array.isArray(listing) || listing === null || listing === undefined) {return null;}
          return listing;
        });
      } catch (error) {
        throw toTransportError(error);
      }
    })
  );
}
