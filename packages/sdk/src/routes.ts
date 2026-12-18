import { createArtifactsError } from './errors.js';
import type { ArtifactsError } from './errors.js';
import { SDK_PATHS_RESOURCE } from './file-paths-route.js';
import { NAMESPACE_NAME_RE, REPO_NAME_RE, artifactsPath, unsafeRequestError } from './paths.js';
import { SDK_FROM_TEMPLATE_RESOURCE, SDK_REFS_ACTION } from './refs.js';
import type { HttpMethod, TransportRequest } from './transport.js';

export const REPO_NAME_RULE = 'Repository names start with a letter or digit, then letters, digits, ".", "_" or "-"';

export const HASH_RE = /^[0-9a-f]{40}$/i;

/**
 * The namespace segment that means "the proxy's default binding":
 * `/namespaces/_default/repos/:repo/…`. `handleArtifacts` serves it from its
 * `binding`. No real namespace can take it: `NAMESPACE_NAME_RE` needs a
 * leading letter or digit.
 */
export const DEFAULT_NAMESPACE = '_default';

/**
 * One Artifacts REST route, or one of the SDK's `_sdk` routes, with its names
 * decoded. `parseArtifactsRequest` reads it from a path.
 */
export type ArtifactsRoute =
  | { resource: 'namespaces' }
  | { resource: 'namespace' | 'repos'; namespace: string }
  /** `POST …/tokens` creates one (the repo is in the body); `DELETE …/tokens/:id` revokes one. */
  | { resource: 'tokens'; namespace: string; repo?: undefined; tokenId?: string }
  /** `GET …/repos/:repo/tokens` lists the repo's tokens. */
  | { resource: 'tokens'; namespace: string; repo: string; tokenId?: undefined }
  | { resource: 'repo' | 'fork' | 'import' | 'log' | 'file' | 'refs' | 'paths' | 'from-template'; namespace: string; repo: string }
  | { resource: 'commit' | 'tree' | 'blob'; namespace: string; repo: string; hash: string }
  | { resource: 'raw'; namespace: string; repo: string; ref: string; filePath: string };

/**
 * The methods each route takes, the one list: the router answers 404 to any
 * other, and an `authorize` rule map (`AuthorizeRules`) has a key for each.
 * `tokens` takes POST on `…/tokens`, DELETE on `…/tokens/:id` and GET on
 * `…/repos/:repo/tokens`.
 */
export const ROUTE_METHODS = {
  namespaces: ['GET', 'POST'],
  namespace: ['GET', 'DELETE'],
  repos: ['GET', 'POST'],
  repo: ['GET', 'DELETE'],
  tokens: ['GET', 'POST', 'DELETE'],
  fork: ['POST'],
  import: ['POST'],
  'from-template': ['POST'],
  log: ['GET'],
  refs: ['GET'],
  paths: ['GET'],
  commit: ['GET'],
  tree: ['GET'],
  blob: ['GET'],
  file: ['GET'],
  raw: ['GET'],
} as const satisfies Record<ArtifactsRoute['resource'], ReadonlyArray<HttpMethod>>;

/** A method `resource` takes, from `ROUTE_METHODS`. */
export type ArtifactsRouteMethod<R extends ArtifactsRoute['resource']> = (typeof ROUTE_METHODS)[R][number];

/** A route with the method it was asked with, and `path`, its one spelling: the only path to send on. */
export type ParsedArtifactsRequest = ArtifactsRoute & { method: HttpMethod; path: string };

/** How `createArtifactsHandler` and `handleArtifacts` start their 400 for a route they do not know. */
export const UNKNOWN_PROXY_ROUTE = 'Unsupported or invalid Artifacts route';

type Match = [ArtifactsRoute, ReadonlyArray<HttpMethod>] | ArtifactsError | null;

/** `route` with the methods it takes here: all of its `ROUTE_METHODS`, or some of them (`tokens` by path shape). */
function takes<R extends ArtifactsRoute>(route: R, methods: ReadonlyArray<ArtifactsRouteMethod<R['resource']>> = ROUTE_METHODS[route.resource]): Match {
  return [route, methods];
}

function invalid(message: string, code: number): ArtifactsError {
  return createArtifactsError(message, 400, [{ code, message }]);
}

/** The route decoded segments name, with the methods it takes. */
function match(parts: ReadonlyArray<string>): Match {
  const [root, namespace, kind, repo, action, arg] = parts;
  if (root !== 'namespaces') {
    return null;
  }
  if (namespace === undefined) {
    return takes({ resource: 'namespaces' });
  }
  if (namespace !== DEFAULT_NAMESPACE && !NAMESPACE_NAME_RE.test(namespace)) {
    return invalid(`Invalid namespace name ${JSON.stringify(namespace)}`, 10_101);
  }
  if (kind === undefined) {
    return takes({ resource: 'namespace', namespace });
  }
  if (kind === 'tokens') {
    if (parts.length > 4) {
      return null;
    }
    return repo === undefined ? takes({ resource: 'tokens', namespace }, ['POST']) : takes({ resource: 'tokens', namespace, tokenId: repo }, ['DELETE']);
  }
  if (kind !== 'repos') {
    return null;
  }
  if (repo === undefined) {
    return takes({ resource: 'repos', namespace });
  }
  if (!REPO_NAME_RE.test(repo)) {
    return invalid(`Invalid repo name ${JSON.stringify(repo)}. ${REPO_NAME_RULE}`, 10_101);
  }
  const scope = { namespace, repo };
  if (action === undefined) {
    return takes({ resource: 'repo', ...scope });
  }
  if (action === 'raw') {
    // A ref may hold a `/` (`feature%2Fx`); file path pieces never do, so joining them is exact.
    return arg !== undefined && parts.length > 6 ? takes({ resource: 'raw', ...scope, ref: arg, filePath: parts.slice(6).join('/') }) : null;
  }
  if (arg === undefined) {
    if (action === 'fork' || action === 'import') {
      return takes({ resource: action, ...scope });
    }
    if (action === 'tokens') {
      return takes({ resource: 'tokens', ...scope }, ['GET']);
    }
    return action === 'log' || action === 'file' ? takes({ resource: action, ...scope }) : null;
  }
  if (parts.length > 6) {
    return null;
  }
  if (action === 'commit' || action === 'tree' || action === 'blob') {
    if (HASH_RE.test(arg)) {
      return takes({ resource: action, ...scope, hash: arg });
    }
    const hint =
      action === 'tree'
        ? '. Pass a 40-character tree hash (for a branch root, read its tip commit with listCommits({ ref, limit: 1 }) and pass commit.treeHash)'
        : '';
    return invalid(`Invalid SHA-1 hash ${JSON.stringify(arg)}${hint}`, 10_100);
  }
  if (action === SDK_REFS_ACTION && (arg === 'refs' || arg === SDK_PATHS_RESOURCE)) {
    return takes({ resource: arg, ...scope });
  }
  return action === SDK_REFS_ACTION && arg === SDK_FROM_TEMPLATE_RESOURCE ? takes({ resource: 'from-template', ...scope }) : null;
}

/**
 * Reads an encoded request path (`/namespaces/ns/repos/x/...`) as a route, or
 * says why it is not one: 400 for an unsafe path or query value (see
 * `unsafeRequestError`), a malformed escape, a bad namespace or repo name
 * (10101) or hash (10100); 404 for no route, or a method the route does not
 * take. Each segment is decoded once and matched decoded, so `%74okens` is the
 * `tokens` route, and sent on as `tokens`.
 */
export function parseArtifactsRequest(
  req: { method: string; path: string; query?: TransportRequest['query'] }
): ParsedArtifactsRequest | ArtifactsError {
  const unsafe = unsafeRequestError(req);
  if (unsafe) {
    return unsafe;
  }
  let parts: Array<string>;
  try {
    parts = req.path.split('/').slice(1).map(decodeURIComponent);
  } catch {
    return createArtifactsError(`Refusing Artifacts request path ${JSON.stringify(req.path)}: it is not valid percent-encoding`, 400);
  }
  const found = match(parts);
  if (found !== null && !Array.isArray(found)) {
    return found;
  }
  const method = found?.[1].find((allowed) => allowed === req.method);
  if (!found || !method) {
    return createArtifactsError(`Unknown Artifacts route ${req.method} ${req.path}`, 404);
  }
  return { ...found[0], method, path: artifactsPath(parts) };
}
