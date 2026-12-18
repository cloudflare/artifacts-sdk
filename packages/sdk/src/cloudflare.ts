import { ArtifactsError, createArtifactsError } from './errors.js';
import { assertKnownOptions } from './options.js';
import { artifactsPath, namespaceError } from './paths.js';
import { LIST_REFS_PAGE_SIZE, REFS_TOKEN_TTL_SECONDS, createRefsReader } from './refs.js';
import {
  LIST_MAX_LIMIT,
  LIST_SCAN_MAX_REPOS,
  matchesRepoSearch,
  normalizeSearchTerm,
  pageRepoMatches,
  scanRepoPages,
} from './repo-search.js';
import type { RefsPolicy } from './refs.js';
import { parseArtifactsRequest } from './routes.js';
import { buildQueryString, executeFetch, isJsonErrorResponse, readCreatedToken } from './transport.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from './transport.js';
import { withTreeListing } from './tree-listing.js';
import { TREE_LISTING_PAGE_SIZE, pagedTreeListing } from './tree-listing-pages.js';
import type { TreeListingPage } from './tree-listing-pages.js';
import type { ArtifactRepo, ArtifactToken, CreateTokenResultWire } from './types.js';

/** Pages of a repo's active tokens a revoke searches (100 each). */
const REVOKE_ACTIVE_MAX_PAGES = 50;
/** Pages of all its tokens, newest first, a revoke of a token that is not active searches. */
const REVOKE_INACTIVE_MAX_PAGES = 5;

/**
 * A deploy without the route: an unknown route is a plain-text 404, while a
 * missing repo is a JSON 404 envelope. 503 is a rollout between versions.
 */
function isRouteMissing(error: unknown): boolean {
  return error instanceof ArtifactsError && (error.status === 503 || (error.status === 404 && !isJsonErrorResponse(error)));
}

export interface CloudflareTransportOptions extends RefsPolicy {
  accountId: string;
  apiToken: string;
  /** Defaults to `https://api.cloudflare.com/client/v4`. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Direct Cloudflare v4 API transport, with an API token. Server only (Workers,
 * Node, edge routes), which is why it is exported from
 * `@cloudflare/artifacts/server`: never ship `apiToken` to a browser.
 *
 * Repo `search` scans the namespace 200 repos per request (capped at 5,000
 * repos, 413 past the cap) so descriptions match and `totalCount`/`hasMore`
 * are exact before paging.
 */
export function createCloudflareTransport(
  options: CloudflareTransportOptions
): ArtifactsTransport {
  assertKnownOptions('createCloudflareTransport', options, ['accountId', 'apiToken', 'baseUrl', 'fetch', 'refsFallback']);
  const baseUrl = (options.baseUrl ?? 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');
  const prefix = `${baseUrl}/accounts/${encodeURIComponent(options.accountId)}/artifacts`;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

  const auth = { Authorization: `Bearer ${options.apiToken}` };
  const send = <T>(req: TransportRequest) =>
    executeFetch<T>(`${prefix}${req.path}${buildQueryString(req.query)}`, req, auth, fetchImpl);

  /** The SDK-only refs route: `GET …/refs`, or git `info/refs` with a 60 s read token where REST has no `/refs`. */
  const readRefs = createRefsReader({
    refsFallback: options.refsFallback,
    listPage: async (namespace, repo, cursor, signal) => {
      try {
        const page = await send<{ head?: { target?: string | null } | null; refs: Array<{ name: string; hash: string; peeled_hash?: string }> }>({
          method: 'GET',
          path: artifactsPath(['namespaces', namespace, 'repos', repo, 'refs']),
          query: { limit: LIST_REFS_PAGE_SIZE, cursor },
          signal,
        });
        return {
          head: page.data?.head,
          refs: page.data?.refs?.map((ref) => ({ name: ref.name, hash: ref.hash, peeledHash: ref.peeled_hash })),
          cursor: page.resultInfo?.cursor,
        };
      } catch (error) {
        if (isRouteMissing(error)) {
          return null;
        }
        throw error;
      }
    },
    mint: async (namespace, repo) => {
      const [info, token] = await Promise.all([
        send<ArtifactRepo>({ method: 'GET', path: artifactsPath(['namespaces', namespace, 'repos', repo]) }),
        send<CreateTokenResultWire>({
          method: 'POST',
          path: artifactsPath(['namespaces', namespace, 'tokens']),
          body: { repo, scope: 'read', ttl: REFS_TOKEN_TTL_SECONDS },
        }),
      ]);
      return { remote: info.data.remote, token: readCreatedToken(token.data), expiresAt: token.data.expires_at };
    },
    fetch: fetchImpl,
  });

  /** One kind of the repo's tokens, page by page, until `tokenId` or the end; `null` past `maxPages`. */
  async function findToken(path: string, state: 'active' | 'all', tokenId: string, maxPages: number, signal?: AbortSignal) {
    for (let page = 1; page <= maxPages; page++) {
      const res = await send<Array<ArtifactToken>>({ method: 'GET', path, query: { state, page, per_page: 100 }, signal });
      const tokens = res.data ?? [];
      const found = tokens.find((token) => token.id === tokenId);
      if (found) {
        return found;
      }
      if (tokens.length < 100) {
        return undefined;
      }
    }
    return null;
  }

  /**
   * REST revokes by id across the whole namespace. Like a binding, revoke only
   * a token of `repo`: find it in that repo's tokens first. Active tokens
   * first (usually one page); a few pages of all tokens, newest first, then
   * tell an already expired or revoked token of the repo from another repo's.
   * Every `refs()` call used to leave a revoked token behind, so a full scan
   * of `state: 'all'` could run out of pages before an active token.
   */
  async function revokeIfOwned(namespace: string, repo: string, tokenId: string, req: TransportRequest) {
    const path = artifactsPath(['namespaces', namespace, 'repos', repo, 'tokens']);
    const active = await findToken(path, 'active', tokenId, REVOKE_ACTIVE_MAX_PAGES, req.signal);
    if (active) {
      return send(req);
    }
    if (active === null) {
      throw createArtifactsError(
        `Repo ${repo} has more than ${REVOKE_ACTIVE_MAX_PAGES * 100} active tokens; the SDK cannot check that ${tokenId} is one of them`,
        413
      );
    }
    const any = await findToken(path, 'all', tokenId, REVOKE_INACTIVE_MAX_PAGES, req.signal);
    if (any && (any.state === 'expired' || any.state === 'revoked')) {
      // Already expired or revoked: nothing to do, and REST answers 200 for it too.
      return { data: { id: tokenId } };
    }
    if (any) {
      // The repo's token, though the active list missed it: revoke it rather than report it gone.
      return send(req);
    }
    throw createArtifactsError(`Token ${tokenId} is not an active token of repo ${repo}`, 404, [{ code: 10_200, message: 'Token not found' }]);
  }

  /**
   * Upstream REST `search` matches repo names only and omits `total_count` in
   * cursor mode. Scan the namespace page by page (200 per request, capped at
   * 5,000 repos) so descriptions match and `totalCount`/`hasMore` are exact.
   */
  async function searchRepos(path: string, term: string, req: TransportRequest) {
    const rawLimit = req.query?.limit;
    const limit = rawLimit === undefined || rawLimit === '' ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT)) {
      throw createArtifactsError(`limit must be a whole number from 1 to ${LIST_MAX_LIMIT}`, 400, [
        { code: 10_100, message: `limit must be a whole number from 1 to ${LIST_MAX_LIMIT}` },
      ]);
    }
    const all = await scanRepoPages(
      async (cursor) => {
        const page = await send<Array<ArtifactRepo>>({
          method: 'GET',
          path,
          query: { limit: LIST_MAX_LIMIT, cursor, sort: req.query?.sort, direction: req.query?.direction },
          signal: req.signal,
        });
        return {
          items: page.data ?? [],
          cursor: page.resultInfo?.cursor,
          hasMore: page.resultInfo?.has_more,
        };
      },
      {
        signal: req.signal,
        overCapMessage: `Searching repos reads at most ${LIST_SCAN_MAX_REPOS} repos; this namespace has more.`,
      }
    );
    const matches = all.filter((repo) => matchesRepoSearch(repo, term));
    const cursor = typeof req.query?.cursor === 'string' && req.query.cursor !== '' ? req.query.cursor : undefined;
    return pageRepoMatches(matches, limit, cursor);
  }

  return withTreeListing({
    direct: true,
    async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
      // Matched decoded and sent re-encoded, so `%74okens` cannot skip the
      // revoke check here and still mean `tokens` to REST.
      const parsed = parseArtifactsRequest(req);
      if (!('resource' in parsed)) {
        throw parsed;
      }
      if ('namespace' in parsed || parsed.method === 'POST') {
        const name = 'namespace' in parsed ? parsed.namespace :
          req.body && typeof req.body === 'object' && 'namespace' in req.body ? req.body.namespace : undefined;
        const invalid = namespaceError(name);
        if (invalid) {throw invalid;}
      }
      const canonical = { ...req, path: parsed.path };
      if (parsed.resource === 'repos' && parsed.method === 'GET' && typeof req.query?.search === 'string') {
        const term = normalizeSearchTerm(req.query.search);
        if (term) {
          // SAFETY: `GET /namespaces/:ns/repos` always answers `Array<ArtifactRepo>`.
          return (await searchRepos(parsed.path, term, canonical)) as TransportResponse<T>;
        }
        const { search: _blank, ...rest } = req.query;
        return send<T>({ ...canonical, query: rest });
      }
      if (parsed.resource === 'refs') {
        // SAFETY: the refs route always answers ArtifactRefs.
        return { data: (await readRefs(parsed.namespace, parsed.repo, req.signal, req.nativeRefsOnly)) as T };
      }
      if (parsed.resource === 'tokens' && parsed.tokenId !== undefined) {
        const repo = req.query?.repo;
        if (typeof repo !== 'string' || repo === '') {
          throw createArtifactsError('Revoking a token needs the repo name (?repo=)', 400);
        }
        // SAFETY: revoking answers `{ id }`, the DeleteResult its callers ask for.
        return (await revokeIfOwned(parsed.namespace, repo, parsed.tokenId, canonical)) as TransportResponse<T>;
      }
      return send<T>(canonical);
    },
  }, pagedTreeListing(async (namespace, repo, { ref, path, maxDepth, cursor }, signal): Promise<TreeListingPage | null> => {
    try {
      const page = await send<TreeListingPage>({
        method: 'GET',
        path: artifactsPath(['namespaces', namespace, 'repos', repo, 'tree']),
        query: { ref, path, recursive: true, limit: TREE_LISTING_PAGE_SIZE, max_depth: maxDepth, cursor },
        signal,
      });
      return { incomplete: page.data?.incomplete, truncated: page.data?.truncated, entries: page.data?.entries, cursor: page.resultInfo?.cursor };
    } catch (error) {
      if (isRouteMissing(error)) {
        return null;
      }
      throw error;
    }
  }));
}
