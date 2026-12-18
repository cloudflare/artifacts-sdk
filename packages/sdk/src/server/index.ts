/**
 * Server-side Web Standard proxy handler (`Request -> Response`) for Cloudflare Artifacts.
 *
 * Works on Cloudflare Workers (via `env.ARTIFACTS` bindings OR a Cloudflare API token),
 * Hono, Next.js App Router, Remix, and Node 20+.
 *
 * Security & performance guarantees:
 * - Rejects path traversal (`..`, `%2e%2e`, null bytes)
 * - Strictly allowlists the Artifacts REST routes, plus the SDK's own `_sdk` routes
 *   (refs, file paths listed here, and templates)
 * - Refuses cross-site writes (CSRF): a POST must be `application/json`, and a
 *   write from another site (`Origin`, `Sec-Fetch-Site`) is refused unless it
 *   comes from `corsOrigin`
 * - Forwards only the documented fields of a write body, spelt exactly, and
 *   only the query parameters the route takes, so upstream acts on the values
 *   `authorize` checked
 * - Runs your `authorize` rules on every request. `createArtifactsHandler`
 *   requires them (`AuthorizeRules`), and refuses any route or method they do
 *   not list. The read-only `handleArtifacts` does not: without them,
 *   anyone who can reach its route can read every repo in its bindings. A
 *   policy hook that throws, or a list `filterRepos` can't check, fails closed
 * - Sets `Cache-Control: private, no-store` on every response, so no browser or
 *   shared cache serves one user's data to the next without `authorize`. With
 *   `cacheImmutableObjects`, content-addressed Git objects (`/commit/:sha`,
 *   `/tree/:sha`, `/blob/:sha`) get `private, max-age=31536000, immutable`
 * - Answers with `nosniff` and a sandboxing CSP, so a repo's HTML or SVG, or an
 *   upstream error page, cannot run script on your origin, and passes on only
 *   the upstream headers it needs (never an upstream CORS grant or cookie)
 * - Answers an upstream 5xx, 401 or 403, or an error that is not an Artifacts
 *   envelope, with a generic message and logs the detail, so the browser never
 *   sees server internals; Artifacts' 4xx error envelopes pass as sent
 */
import { refsFallbackOf } from '../refs.js';
import type { RefsPolicy } from '../refs.js';
import { createBindingTransport } from '../binding.js';
import type { ArtifactsWorkerBinding } from '../binding.js';
import { Effect } from 'effect';
import { makeArtifactsEffectClient } from '../effect/index.js';
import type { ArtifactsEffectClient } from '../effect/index.js';
import { readFilePathsQuery, routeCapMessage } from '../file-paths-route.js';
import { assertKnownOptions } from '../options.js';
import { LruCache } from '../lru.js';
import { NAMESPACE_NAME_RE, REPO_NAME_RE, artifactsPath, namespaceError } from '../paths.js';
import {
  LIST_MAX_LIMIT,
  LIST_SCAN_MAX_REPOS,
  matchesRepoSearch,
  normalizeSearchTerm,
  pageRepoMatches,
} from '../repo-search.js';
import { DEFAULT_NAMESPACE, REPO_NAME_RULE, ROUTE_METHODS, UNKNOWN_PROXY_ROUTE, parseArtifactsRequest } from '../routes.js';
import type { ArtifactsRoute, ArtifactsRouteMethod, ParsedArtifactsRequest } from '../routes.js';
import { allowTemplateUrlProblem, parseArtifactsTemplate } from '../templates.js';
import { ArtifactsError, createArtifactsError } from '../errors.js';
import { readStreamCapped } from '../streams.js';
import { createCloudflareTransport } from '../cloudflare.js';
import { isNonEnvelopeErrorResponse } from '../transport.js';
import type { ArtifactsTransport, HttpMethod, TransportRequest, TransportResponse } from '../transport.js';
import { treeListingOf, withTreeListing } from '../tree-listing.js';
import type { AllowTemplateUrlOptions, ArtifactNamespace, ArtifactRepo, CloudflareEnvelope, TokenScope } from '../types.js';

// Server-only transports: a binding, or an API token. Here and not in the root
// entry, so browser code cannot import them and browser bundles leave them out.
export {
  createReadOnlyArtifactsClient,
  type ReadOnlyArtifactsClient,
  type ReadOnlyNamespaceClient,
  type ReadOnlyRepoHandle,
} from './reader.js';
export {
  createReadOnlyBindingTransport,
  type ReadOnlyArtifactsWorkerBinding,
  type ReadOnlyArtifactsWorkerRepo,
  type ReadOnlyBindingTransportOptions,
  createBindingTransport,
  type ArtifactsBindingCreateResult,
  type ArtifactsBindingRepoInfo,
  type ArtifactsWorkerBinding,
  type ArtifactsWorkerRepo,
  type BindingTransportOptions,
} from '../binding.js';
export { createCloudflareTransport, type CloudflareTransportOptions } from '../cloudflare.js';
/** The shape of the handler's `transport` option, for a custom transport. */
export type { ArtifactsTransport } from '../transport.js';
/** The REST API's wire shapes (snake_case bodies, epoch-second commit times, the v4 envelope), for a custom transport or gateway. */
export type {
  ArtifactCommitWire,
  CloudflareEnvelope,
  CreateRepoWire,
  CreatedTokenSecret,
  CreateTokenResultWire,
  CreateTokenWire,
  ForkRepoWire,
  ImportRepoWire,
} from '../types.js';

/**
 * What a request is for. `namespaces` (list, create), `namespace` (get,
 * delete), `repos` (list, create), `repo` (get, delete), `tokens` (list with
 * GET, mint with POST, revoke with DELETE), `fork`, `import`, `from-template`,
 * `log`, `refs`, `paths`, `commit`, `tree`, `blob`, `file`, `raw`.
 */
export type ArtifactsRouteResource = ArtifactsRoute['resource'];

/** What `authorize` sees on every route; `ParsedArtifactsRoute` adds `resource` and its `body`. */
interface ParsedArtifactsRouteFields {
  method: string;
  /** Path relative to the proxy mount point (e.g. `/namespaces/my-ns/repos/app/log`). */
  subpath: string;
  namespace?: string;
  repo?: string;
  /** On `POST …/repos/:repo/fork`: the new repo's name, from the body. `repo` is the source. */
  targetRepo?: string;
  /** On `POST …/tokens`: the scope asked for, from the body. Let read-only users mint `read` tokens. */
  tokenScope?: TokenScope;
  /** On `POST …/tokens`: the lifetime asked for, in seconds. A body without one means Artifacts' 86,400, which the handler refuses (400) unless `maxTokenTtlSeconds` allows it. */
  tokenTtlSeconds?: number;
  /** On `raw`, `file` and `paths` (`?ref=`): the ref asked for. `parseArtifactsRoute` reads only the path, so only on `raw`. */
  ref?: string;
  /**
   * On `raw` and `file` (`?path=`): the file path as sent on, without empty
   * pieces or a leading `/`. On `paths` (`?path=`): the folder listed, spelled
   * the same way.
   */
  filePath?: string;
  isMutation: boolean;
  isImmutableObject: boolean;
}

/**
 * A parsed route. Checking `resource` narrows `body` to that route's fields,
 * in their wire spelling: after `route.resource === 'fork'`,
 * `route.body?.read_only` is `boolean | undefined`, and `route.body?.readOnly`
 * does not compile.
 */
export type ParsedArtifactsRoute = {
  [R in ArtifactsRouteResource]: ParsedArtifactsRouteFields & {
    resource: R;
    /**
     * On a POST: the body the upstream gets, as checked (only the route's
     * documented fields, each of its JSON type). The request `authorize` gets
     * carries exactly these bytes. Routes that take no body have none.
     */
    body?: ArtifactsRouteBody<R>;
  };
}[ArtifactsRouteResource];

/** A write body's fields for one route, with the JSON type each must have. */
export type ArtifactsRouteBody<R extends ArtifactsRouteResource> = (typeof ROUTE_POLICY)[R] extends { body: infer Fields extends Readonly<Record<string, BodyFieldType>> }
  ? { readonly [K in keyof Fields]?: BodyFieldValue[Fields[K]] }
  : never;

/**
 * The parsed route passed to `filterRepos`: a repo list (`resource: 'repos'`),
 * or a request by repo name (`route.repo` set). Both belong to one namespace.
 */
export type FilterReposRoute = ParsedArtifactsRoute & {
  namespace: string;
};

export type AuthorizeResult =
  | boolean
  | Response
  | { allowed: boolean; status?: number; message?: string };

/** What the handler runs for `authorize`: the lookup a rule map compiles to, or `handleArtifacts`' allow-all without one. */
type AuthorizeCheck = (request: Request, route: ParsedArtifactsRoute) => AuthorizeResult | Promise<AuthorizeResult>;

/** A parsed route of one `resource`, as its `AuthorizeRules` rule gets it. */
export type ParsedArtifactsRouteOf<R extends ArtifactsRouteResource> = Extract<ParsedArtifactsRoute, { resource: R }>;

/**
 * One rule in `AuthorizeRules`: `true` lets the route and method through,
 * `false` refuses it (403), and a function `(request, route)` decides. A
 * function written for any `ParsedArtifactsRoute` fits every rule, so one
 * check (a signed-in session, say) can be reused across rules.
 */
export type AuthorizeRule<R extends ArtifactsRouteResource = ArtifactsRouteResource> =
  | boolean
  | ((request: Request, route: ParsedArtifactsRouteOf<R>) => AuthorizeResult | Promise<AuthorizeResult>);

/**
 * `authorize` as a rule for each route and method, refusing (403) whatever
 * it does not list. It has a key for every `route.resource`, the `_sdk`
 * routes (`refs`, `paths`, `from-template`) too: `false` refuses the whole
 * resource, or an object has a rule for each method the resource takes
 * (`repo: { GET: canOpen, DELETE: canWrite }`). A `HEAD` request uses the
 * `GET` rule.
 *
 * A new SDK resource or method, in a minor version too, is a type error in
 * this map on purpose, so nobody allows it without deciding. To keep it off,
 * add `name: false`. TypeScript rejects a missing route or method at compile
 * time; in plain JavaScript (or at run time), a partial map starts fine and
 * answers 403 for any route or method it omits, so a route added in a later
 * SDK version stays closed until you list it. A key the SDK does not know is a
 * `TypeError` at setup. `authorize` guards operations, not CORS preflight
 * (`OPTIONS` 204) or invalid requests. `filterRepos` still runs after a rule
 * allows a request.
 */
export type AuthorizeRules = {
  readonly [R in ArtifactsRouteResource]: false | { readonly [M in ArtifactsRouteMethod<R>]: AuthorizeRule<R> };
};

/** The resources `handleArtifacts` asks `authorize` about: those read with GET, but not tokens or the namespace list, which it refuses first. */
type ReadResource = Exclude<{ [R in ArtifactsRouteResource]: 'GET' extends ArtifactsRouteMethod<R> ? R : never }[ArtifactsRouteResource], 'tokens' | 'namespaces'>;

/**
 * `AuthorizeRules` for the read-only `handleArtifacts`: a `GET` rule (also
 * used for `HEAD`) for each resource it reads, or `false`. TypeScript rejects
 * write keys in a read-only map; plain JavaScript callers can set them, but
 * they never run because writes get 405 before `authorize`. Like
 * `AuthorizeRules`, TypeScript rejects a missing resource at compile time,
 * while at run time a partial map starts fine and answers 403 for any route it
 * omits.
 */
export type ReadAuthorizeRules = {
  readonly [R in ReadResource]: false | { readonly GET: AuthorizeRule<R> };
};

/** A rule found by a resource and method only known at run time; the router has checked that `route` is that resource's (method syntax, so every `AuthorizeRule<R>` fits). */
interface RuntimeRule {
  check(request: Request, route: ParsedArtifactsRoute): AuthorizeResult | Promise<AuthorizeResult>;
}
type RuntimeRules = Readonly<Partial<Record<string, false | Readonly<Partial<Record<string, boolean | RuntimeRule['check']>>>>>>;

/** Why `rules` is not a rule map, or `null`. Keys are checked against `ROUTE_METHODS`, so a misspelt one cannot be ignored; values are checked for JavaScript callers. */
function authorizeRulesProblem(rules: RuntimeRules): string | null {
  const methodsOf: Readonly<Partial<Record<string, ReadonlyArray<string>>>> = ROUTE_METHODS;
  for (const [resource, methods] of Object.entries(rules)) {
    const takes = Object.hasOwn(methodsOf, resource) ? methodsOf[resource] : undefined;
    if (!takes) {
      return `\`authorize.${resource}\` is not a route resource (they are ${Object.keys(ROUTE_METHODS).map((name) => `\`${name}\``).join(', ')})`;
    }
    if (methods === false) {
      continue;
    }
    if (typeof methods !== 'object' || methods === null || Array.isArray(methods)) {
      return `\`authorize.${resource}\` must be false or a rule for each method, such as { GET: true }, not ${describeValue(methods)}`;
    }
    for (const [method, rule] of Object.entries(methods)) {
      if (!takes.includes(method)) {
        return `\`authorize.${resource}.${method}\`: ${resource} takes ${takes.join(', ')}${method === 'HEAD' ? ' (HEAD uses the GET rule)' : ''}`;
      }
      if (typeof rule !== 'boolean' && typeof rule !== 'function') {
        return `\`authorize.${resource}.${method}\` must be true, false or a function (request, route), not ${describeValue(rule)}`;
      }
    }
  }
  return null;
}

function isResponseObject(verdict: AuthorizeResult): verdict is Response {
  return (
    typeof verdict === 'object' &&
    verdict !== null &&
    !('allowed' in verdict) &&
    typeof verdict.status === 'number' &&
    'headers' in verdict
  );
}

interface ApiTokenUpstream extends RefsPolicy {
  accountId: string;
  apiToken: string;
  /** Cloudflare API base URL. Defaults to `https://api.cloudflare.com/client/v4`. */
  apiBaseUrl?: string;
  fetch?: typeof fetch;
}

export type ArtifactsHandlerUpstream =
  | ApiTokenUpstream
  | (RefsPolicy & {
      /**
       * Workers bindings keyed by the namespace each is bound to
       * (`{ 'acme-agents': env.ARTIFACTS }`). No API token needed. Account-wide
       * routes only see these namespaces.
       */
      namespaces: Record<string, ArtifactsWorkerBinding>;
      /** Used only to read git `info/refs` for the refs route where a binding has no `listRefs`. Defaults to the global `fetch`. */
      fetch?: typeof fetch;
    })
  | {
      /** Any SDK transport, such as `createMockArtifactsTransport()` for tests and demos. */
      transport: ArtifactsTransport;
    };

export type ArtifactsHandlerOptions = ArtifactsHandlerUpstream & {
  /**
   * Mount prefix to strip from incoming request URLs (e.g. `/api/artifacts`).
   * Requests outside it get a 404. Defaults to `''`.
   */
  basePath?: string;
  /**
   * Required: a rule for each route and method (`AuthorizeRules`); without it,
   * or given a function, `createArtifactsHandler` throws a `TypeError`. The
   * rule for the request runs before it is forwarded with the server's binding
   * or API token. A rule returns `false` or a custom `Response` to reject. Check the
   * caller's session against `route.namespace` and `route.repo`; on
   * `POST …/tokens` and `POST …/repos`, `route.repo` is read from the body (400
   * without a valid name), and
   * on `DELETE …/tokens/:id` from the required `?repo=`. On a fork, `route.repo`
   * is the source and `route.targetRepo` the new repo, from the body. On
   * `POST …/tokens`, `route.tokenScope` and `route.tokenTtlSeconds` say what
   * the caller asked for. On a POST, `route.body` is the body the upstream
   * gets, and `request` carries the same bytes. `route` is the rule's own
   * copy: changing it changes nothing sent. Only `true` or `{ allowed: true }` lets a request
   * through; anything else, or a throw, is a 403 (or the denial's `status`,
   * when it is 400-599). A check for the whole request belongs in the Worker
   * before it calls the handler.
   */
  authorize: AuthorizeRules;
  /**
   * CORS origin for a browser app on another origin, as one exact origin such as
   * `https://app.example.com`. Leave unset when the app and the proxy share an origin.
   * Writes (POST, DELETE) from any other site are refused before `authorize`.
   */
  corsOrigin?: string;
  /**
   * Extra request headers the browser app sends (e.g. `['X-Tenant-Id']`), on top
   * of `Authorization` and `Content-Type`. Needs `corsOrigin`.
   */
  corsAllowHeaders?: Array<string>;
  /**
   * Send `Access-Control-Allow-Credentials: true`, for an app on another origin
   * that authenticates with cookies (`credentials: 'include'`). Needs `corsOrigin`.
   */
  corsCredentials?: boolean;
  /**
   * Allow listing and creating namespaces (`GET`/`POST /namespaces`). These routes span
   * every tenant on the account and have no namespace for `authorize` to check, so they
   * are blocked by default. Turn this on only for admin tools, and still gate them in `authorize`.
   */
  allowAccountRoutes?: boolean;
  /**
   * Let callers create repos from a template URL
   * (`POST …/repos/:repo/_sdk/from-template` with `{ url, branch?, depth? }`),
   * from these hosts only. Off by default, so no caller can make Artifacts
   * fetch a URL you did not allow; `authorize` still runs first. Without at
   * least one host in `hosts` it throws a `TypeError` at setup.
   */
  allowTemplateUrl?: AllowTemplateUrlOptions;
  /**
   * The raw import route (`POST …/repos/:repo/import`) takes any URL from the
   * caller, so it is blocked by default. Pass `true`, or a check on the URL,
   * only for admin tools. Use `allowTemplateUrl` for end users. A check that
   * throws refuses the import (403).
   */
  allowImport?: boolean | ((url: string) => boolean);
  /**
   * Longest `ttl` a caller may ask for on `POST …/tokens`, in seconds. Defaults
   * to 3600 (1 hour). Artifacts checks access only when it issues a token, so a
   * token outlives a later change to `authorize`. A `ttl` over it, or not
   * whole seconds from 60, gets a 400. A request without a `ttl` means
   * Artifacts' 86,400: a 400 while the cap is lower (as by default), and sent on as
   * `ttl: 86400` once the cap is 86,400 or more. Raise it, up to 31,536,000,
   * for service tokens. A whole number from 60 to 31,536,000, else a `TypeError` at setup.
   */
  maxTokenTtlSeconds?: number;
  /**
   * Create, fork and import answer with a 24-hour git write `token` for the new
   * repo. The handler removes it from the response unless this is `true`; mint
   * a scoped, short token through `POST …/tokens` instead.
   */
  returnRepoTokens?: boolean;
  /**
   * Trims the repo list (`GET …/repos`) to what this caller may see, after
   * `authorize` allowed the list. `route` is the parsed list route, as
   * `authorize` got it, so `route.namespace` is the namespace being listed. Without it a user allowed one repo still sees
   * every repo name in the namespace. A page can come back shorter than
   * `limit`; one it empties is followed to the next (up to 5 upstream pages).
   * `search` runs here, on the trimmed list, not upstream, and the paging info
   * counts only what the caller sees (`totalCount` is left out), so neither
   * shows anything about the repos it hides. A `search` reads the whole
   * namespace: its 5,000-repo cap (413 past it) counts every repo there,
   * hidden ones too.
   *
   * It also hides repos from requests by name: reads (repo info, refs,
   * history, files, commits, trees, blobs), deleting a repo, a fork's source,
   * and the token routes (mint, list, revoke). Each runs it on `[repoInfo]`,
   * and a repo it drops answers the same 404 as a missing one. The repo info
   * is read once and kept for 30 s per binding (per handler on the REST API
   * or a transport); deletes read fresh info and drop the cache entry, and
   * the filter itself runs on every request. Creating a repo (create, import,
   * template) or forking into one under a hidden repo's name still answers 409.
   *
   * If it throws or returns no array, or the upstream list can't be read, the
   * request fails (502, or 500 for an API answer that isn't JSON) rather than
   * pass the list on unfiltered.
   */
  filterRepos?: (
    request: Request,
    repos: Array<ArtifactRepo>,
    route: FilterReposRoute
  ) => Array<ArtifactRepo> | Promise<Array<ArtifactRepo>>;
  /**
   * Opens the namespace list (`GET /namespaces`) to callers, trimmed to what
   * this one may see, so `listReposAcross('all')` works from a browser without
   * `allowAccountRoutes` (which also opens creating namespaces and shows every
   * tenant's name). `authorize` still runs first, with no `route.namespace`,
   * and `route` is the same parsed route.
   * If it throws or returns no array, the request fails with 502.
   */
  filterNamespaces?: (
    request: Request,
    namespaces: Array<ArtifactNamespace>,
    route: ParsedArtifactsRoute
  ) => Array<ArtifactNamespace> | Promise<Array<ArtifactNamespace>>;
  /**
   * Largest request body the handler reads, in bytes, before `authorize` runs.
   * Defaults to 64 KiB; Artifacts bodies are small JSON objects. Over it: 413.
   * A whole number of at least 1, else a `TypeError` at setup.
   */
  maxBodyBytes?: number;
  /**
   * Let browsers keep commit, tree and blob responses for a year
   * (`private, max-age=31536000, immutable`). Off by default: every response is
   * `private, no-store`, because a cached object is served without `authorize`,
   * even after the signed-in user changes. Turn it on when one browser profile
   * is one user. The SDK client caches these objects in memory either way.
   */
  cacheImmutableObjects?: boolean;
};

/** What Artifacts uses when `POST …/tokens` has no `ttl` (docs/artifacts-api.md, Tokens). */
const ARTIFACTS_DEFAULT_TOKEN_TTL_SECONDS = 86_400;
const DEFAULT_MAX_TOKEN_TTL_SECONDS = 3600;
/** Artifacts' shortest and longest token lifetimes (docs/artifacts-api.md, Tokens). */
const MIN_TOKEN_TTL_SECONDS = 60;
const MAX_TOKEN_TTL_SECONDS = 31_536_000;
/** A field's JSON type in a write body; any other type is a 400 before `authorize`. */
type BodyFieldType = keyof BodyFieldValue;
interface BodyFieldValue {
  string: string;
  number: number;
  boolean: boolean;
  'string | null': string | null;
}

interface RoutePolicy {
  /**
   * The body fields a write takes (docs/artifacts-api.md) and their JSON types.
   * The handler forwards only these, spelt exactly as here: `authorize` and the
   * checks read exact keys, and an upstream decoder that matched `Repo`, `TTL`
   * or `ſcope` to them would act on values nobody checked.
   */
  body?: Readonly<Record<string, BodyFieldType>>;
  /** Answered as bytes, which a transport streams. */
  bytes?: true;
  /** Named by a hash, so its bytes never change (`cacheImmutableObjects`). */
  immutable?: true;
  /** A create whose answer carries the new repo's git write `token` (`returnRepoTokens`). */
  repoToken?: true;
  /** The query parameters each method sends on (the ones the SDK client sends); others are dropped. */
  query?: Readonly<Partial<Record<HttpMethod, ReadonlyArray<string>>>>;
}

const COPY_BODY = { url: 'string', branch: 'string', depth: 'number', read_only: 'boolean' } as const;

const ROUTE_POLICY = {
  namespaces: { body: { namespace: 'string', jurisdiction: 'string' }, query: { GET: ['limit', 'cursor'] } },
  namespace: {},
  repos: {
    body: { name: 'string', description: 'string | null', default_branch: 'string', read_only: 'boolean' },
    repoToken: true,
    query: { GET: ['limit', 'cursor', 'search', 'sort', 'direction'] },
  },
  repo: {},
  tokens: { body: { repo: 'string', scope: 'string', ttl: 'number' }, query: { GET: ['state', 'page', 'per_page'], DELETE: ['repo'] } },
  fork: { body: { name: 'string', description: 'string', read_only: 'boolean', default_branch_only: 'boolean' }, repoToken: true },
  import: { body: COPY_BODY, repoToken: true },
  'from-template': { body: COPY_BODY },
  log: { query: { GET: ['ref', 'limit', 'offset'] } },
  refs: {},
  paths: { query: { GET: ['ref', 'path', 'tree', 'maxDepth', 'maxEntries', 'maxTreeReads'] } },
  commit: { immutable: true },
  tree: { immutable: true },
  blob: { bytes: true, immutable: true },
  file: { bytes: true, query: { GET: ['ref', 'path'] } },
  raw: { bytes: true },
} as const satisfies { [R in ArtifactsRouteResource]: Omit<RoutePolicy, 'query'> & { query?: Readonly<Partial<Record<ArtifactsRouteMethod<R>, ReadonlyArray<string>>>> } };

// `ROUTE_POLICY` keeps its literal types for `ArtifactsRouteBody`; this is the lookup by a resource only known at run time.
const policyOf = (resource: ArtifactsRouteResource): RoutePolicy => ROUTE_POLICY[resource];

type WriteBody = Record<string, string | number | boolean | null>;

/** One request, read once: what `authorize` sees and what the upstream gets. */
interface PreparedArtifactsRequest {
  parsed: ParsedArtifactsRequest;
  /** The route as parsed; each hook gets its own copy. */
  route: ParsedArtifactsRoute;
  /** Carries the bytes of `body`, so `authorize` can still read it. */
  authorizeRequest: Request;
  /** The checked body sent on, also as `route.body`. */
  body: WriteBody | undefined;
  /** The route's one spelling, the parsed query and the checked body. */
  upstream: TransportRequest;
  /** `search`, when `filterRepos` runs it here and not upstream. */
  search: string | undefined;
  /** The caller's `?limit=`, before filtered lists fill in a default upstream limit for cursor mode. */
  callerLimit: number | undefined;
  /** The caller's `?cursor=`, when `filterRepos` + `search` pages the matched list itself. */
  callerCursor: string | undefined;
}
const REPO_RE = REPO_NAME_RE;

function toParsedRoute({ method, path, resource, ...names }: ParsedArtifactsRequest): ParsedArtifactsRoute {
  const route: ParsedArtifactsRoute = { method, subpath: path, resource, isMutation: method !== 'GET', isImmutableObject: policyOf(resource).immutable === true };
  if ('namespace' in names) {
    route.namespace = names.namespace;
  }
  if ('repo' in names && names.repo !== undefined) {
    route.repo = names.repo;
  }
  if ('filePath' in names) {
    route.ref = names.ref;
    route.filePath = names.filePath;
  }
  return route;
}

/**
 * Parses and strictly allowlists one of the Cloudflare Artifacts REST routes,
 * or one of the SDK's `_sdk` routes. `subpath` is the encoded path below the
 * proxy's mount point; `route.subpath` is its one spelling, the one sent on.
 * Returns `null` if the path or method is not a recognized Artifacts endpoint,
 * or the path is not safe to send (a `.` or `..` segment, an empty segment
 * such as `//` or a trailing `/`, a malformed escape).
 */
export function parseArtifactsRoute(
  method: string,
  subpath: string
): ParsedArtifactsRoute | null {
  const parsed = parseArtifactsRequest({ method, path: subpath });
  return 'resource' in parsed ? toParsedRoute(parsed) : null;
}

/** Response headers the handler passes on from an answer; it sets caching, CORS and content policy itself. */
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-length', 'content-disposition', 'etag', 'last-modified', 'retry-after'];

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return typeof value === 'object' && value !== null && typeof (value as { getReader?: unknown }).getReader === 'function';
}

function envelope(res: TransportResponse<unknown>): string {
  const body: CloudflareEnvelope<unknown> = { result: res.data ?? null, success: true, errors: [], messages: [] };
  if (res.resultInfo) {
    body.result_info = res.resultInfo;
  }
  return JSON.stringify(body);
}

/**
 * A transport's answer in the REST API's wire format: bytes with their
 * headers, JSON in the v4 envelope. A write (POST) creates something, so it
 * answers 201, as REST does, whatever the transport.
 */
function render(res: TransportResponse<unknown>, bytes: boolean, method: string): Response {
  if (!bytes || !(isReadableStream(res.data) || ArrayBuffer.isView(res.data))) {
    return new Response(envelope(res), { status: method === 'POST' ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
  }
  const headers = new Headers({ 'Content-Type': res.contentType ?? 'application/octet-stream' });
  if (res.contentLength !== undefined && isReadableStream(res.data)) {
    headers.set('Content-Length', String(res.contentLength));
  }
  if (res.etag !== undefined) {
    headers.set('ETag', res.etag);
  }
  if (res.lastModified !== undefined) {
    headers.set('Last-Modified', res.lastModified);
  }
  if (res.contentDisposition !== undefined) {
    headers.set('Content-Disposition', res.contentDisposition);
  }
  if (isReadableStream(res.data)) {
    return new Response(res.data, { headers });
  }
  const { buffer, byteOffset, byteLength } = res.data;
  const copy = new Uint8Array(byteLength);
  copy.set(new Uint8Array(buffer, byteOffset, byteLength));
  return new Response(copy, { headers });
}

/** Artifacts 403 quota codes passed through the proxy (`10307` is 429, already passed through as a 4xx envelope). */
const QUOTA_FORBIDDEN_CODES = new Set([10_308, 10_309]);

function isQuotaForbiddenEnvelope(errors: ReadonlyArray<unknown>): boolean {
  return (
    errors.length > 0 &&
    errors.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        'code' in entry &&
        typeof entry.code === 'number' &&
        QUOTA_FORBIDDEN_CODES.has(entry.code) &&
        'message' in entry &&
        typeof entry.message === 'string'
    )
  );
}

/**
 * An upstream, binding or SDK error as a REST error envelope, with its status
 * and `Retry-After`. Only an Artifacts error envelope on a 4xx other than 401
 * and 403 (such as `10101` or `10307`), or a 403 quota envelope (`10308`
 * storage limit, `10309` repo count limit), is passed on as sent. Anything
 * else (a 5xx, the server's own credentials refused, other 401/403s, a body
 * that is not an envelope) can name server internals, so the browser gets a
 * generic message and the server log gets the error.
 */
function errorResponse(who: ProxyName, error: unknown): Response {
  const { status, errors, retryAfterSeconds }: { status?: unknown; errors?: unknown; retryAfterSeconds?: unknown } =
    typeof error === 'object' && error !== null ? error : {};
  const answered = upstreamErrorStatus(typeof status === 'number' ? status : 500);
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  const shown =
    hasErrors &&
    !isNonEnvelopeErrorResponse(error) &&
    answered < 500 &&
    ((answered !== 401 && answered !== 403) || (answered === 403 && isQuotaForbiddenEnvelope(errors)));
  if (!shown && !(error instanceof Error && error.name === 'AbortError')) {
    // oxlint-disable-next-line no-console -- the response hides the error, so this is the only trace of it.
    console.error(`${who}: the upstream request failed (${answered}); the response leaves out why`, error);
  }
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (typeof retryAfterSeconds === 'number') {
    headers.set('Retry-After', String(retryAfterSeconds));
  }
  return new Response(
    JSON.stringify({
      result: null,
      success: false,
      errors: shown ? errors : [{ code: 0, message: `The Artifacts request failed upstream (HTTP ${answered}); the server log has the details` }],
      messages: [],
    }),
    { status: answered, headers }
  );
}

/**
 * The status the proxy answers for an upstream error: its own when it is an
 * error status (400-599), 500 when there is none (a dropped connection), and
 * 502 otherwise, such as `success: false` on HTTP 200 or a status a
 * `Response` cannot carry.
 */
function upstreamErrorStatus(status: number): number {
  if (status === 0) {
    return 500;
  }
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
}

/** A JSON object's entries, or `null` when the bytes are not one. Empty bytes are `{}`. */
function jsonObjectOf(bytes: ArrayBuffer): Map<string, unknown> | null {
  if (bytes.byteLength === 0) {
    return new Map();
  }
  try {
    const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof json === 'object' && json !== null && !Array.isArray(json) ? new Map(Object.entries(json)) : null;
  } catch {
    return null;
  }
}

function isBodyValue(value: unknown, type: BodyFieldType): value is string | number | boolean | null {
  // `1e400` parses to Infinity, which `JSON.stringify` sends on as `null`.
  if (typeof value === 'number') {
    return type === 'number' && Number.isFinite(value);
  }
  return typeof value === type || (value === null && type === 'string | null');
}

/**
 * A write's JSON body with only its route's fields, each checked for its JSON
 * type, or why not. One parse, so a repeated key (`{"repo":"mine","repo":"victim"}`)
 * is the value `authorize` sees too.
 */
function writeBodyOf(bytes: ArrayBuffer, fields: Readonly<Record<string, BodyFieldType>>): WriteBody | string {
  const source = jsonObjectOf(bytes);
  if (!source) {
    return 'Artifacts request body must be a JSON object';
  }
  const body: WriteBody = {};
  for (const [field, type] of Object.entries(fields)) {
    if (!source.has(field)) {
      continue;
    }
    const value = source.get(field);
    if (!isBodyValue(value, type)) {
      return `Artifacts request body field "${field}" must be ${type === 'string | null' ? 'a string or null' : `a ${type}`}`;
    }
    body[field] = value;
  }
  return body;
}

const jsonBytes = (value: unknown): ArrayBuffer => new TextEncoder().encode(JSON.stringify(value)).buffer;

/**
 * The template route, answered by an SDK client that only imports from the
 * allowed hosts. A template `parseArtifactsTemplate` refuses is the handler's
 * own 400 or 403, with its message, before any upstream call.
 */
function serveTemplates(transport: ArtifactsTransport, allowTemplateUrl: AllowTemplateUrlOptions) {
  const client = makeArtifactsEffectClient(transport, { allowTemplateUrl });
  return async (namespace: string, repo: string, body: WriteBody, signal?: AbortSignal): Promise<TransportResponse<unknown> | Response> => {
    const params = {
      url: typeof body.url === 'string' ? body.url : '',
      branch: typeof body.branch === 'string' ? body.branch : undefined,
      depth: typeof body.depth === 'number' ? body.depth : undefined,
      readOnly: body.read_only === true,
    };
    try {
      parseArtifactsTemplate(params, { hosts: allowTemplateUrl.hosts });
    } catch (error) {
      if (!(error instanceof ArtifactsError)) {
        throw error;
      }
      return jsonError(error.status, error.message);
    }
    const data = await Effect.runPromise(client.createFromTemplate(namespace, repo, params), { signal });
    // Permission to create a repository does not confer permission to inspect
    // a competing writer's repo. Its own GET must go through the read policy.
    if (data.outcome !== 'confirmed') {
      return jsonError(409, 'Import unconfirmed. Check the existing repository before trying again.');
    }
    return { data };
  };
}

/**
 * How many folder reads the paths route keeps in flight. In a Worker each
 * waits on the binding or the REST API, not on CPU.
 */
const FILE_PATHS_CONCURRENCY = 16;

/** What Artifacts (or the way to it) failed with on the paths route, as opposed to the SDK's own errors about the request. */
const upstreamFailures = new WeakSet<object>();

function markUpstreamFailure(error: unknown): never {
  if (typeof error === 'object' && error !== null) {
    upstreamFailures.add(error);
  }
  throw error;
}

/** The engine the paths route lists and walks with; its cache keeps each tree's list. */
function filePathsEngine(transport: ArtifactsTransport): ArtifactsEffectClient {
  const marked: ArtifactsTransport = {
    direct: transport.direct,
    request: <T>(req: TransportRequest) => transport.request<T>(req).catch(markUpstreamFailure),
  };
  const listTreeFiles = treeListingOf(transport);
  return makeArtifactsEffectClient(
    listTreeFiles ? withTreeListing(marked, (...args) => listTreeFiles(...args).pipe(Effect.tapError((error) => Effect.sync(() => { upstreamFailures.add(error); })))) : marked,
    { concurrency: FILE_PATHS_CONCURRENCY }
  );
}

/** The envelope code for the SDK's own 4xx on the paths route, as Artifacts sends for the same status. */
const OWN_ERROR_CODES = new Map([
  [400, 10_100],
  [404, 10_200],
]);

/** What Workers throw once one request has made all the subrequests it may. */
const SUBREQUEST_LIMIT_RE = /too many (api )?(sub)?requests|subrequest depth limit exceeded/i;

/**
 * The paths route: every file path under the tree, from the engine's cache or
 * listed here (Artifacts' tree listing, else a folder walk) within
 * `FILE_PATHS_ROUTE_LIMITS` and the caller's limits. A list past a limit, or
 * past the Worker's subrequest limit, is a 413 that says so, never a partial
 * list.
 */
async function serveFilePaths(engine: ArtifactsEffectClient, namespace: string, repo: string, query: TransportRequest['query'], signal?: AbortSignal): Promise<TransportResponse<unknown>> {
  const asked = readFilePathsQuery(query);
  if (asked instanceof ArtifactsError) {
    throw asked;
  }
  // The engine outlives the request for its per-tree lists, which never change;
  // `HEAD` and `refs/heads/…` can move with any push, so read them fresh.
  engine.forgetRefs(namespace, repo);
  try {
    return { data: await Effect.runPromise(engine.listFilePaths(namespace, repo, asked.target, asked.limits), { signal }) };
  } catch (error) {
    if (!(error instanceof ArtifactsError)) {
      throw error;
    }
    if (SUBREQUEST_LIMIT_RE.test(error.message)) {
      const message = 'This file tree needs more folder reads than one Worker request may make (the Workers subrequest limit); read it one folder at a time';
      throw createArtifactsError(message, 413, [{ code: 0, message }]);
    }
    if (upstreamFailures.has(error) || error.status < 400 || error.status >= 500 || error.isUnauthorized) {
      throw error;
    }
    // The SDK's own 4xx (a bad ref or path, a missing folder, a limit) names only what the caller sent, so the browser may see it.
    const message = routeCapMessage(error, asked.limits) ?? error.message;
    throw createArtifactsError(message, error.status, [{ code: OWN_ERROR_CODES.get(error.status) ?? 0, message }]);
  }
}

interface CorsHeaders {
  origin: string;
  allowHeaders: string;
  credentials: boolean;
}

function applyCors(headers: Headers, cors: CorsHeaders | null): void {
  if (!cors) {return;}
  headers.set('Access-Control-Allow-Origin', cors.origin);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', cors.allowHeaders);
  if (cors.credentials) {
    headers.set('Access-Control-Allow-Credentials', 'true');
  }
}

/**
 * Why a write is a possible cross-site request forgery, or `null`. Browsers send
 * `Origin` on writes, and newer ones `Sec-Fetch-Site`; server callers send
 * neither and pass. A POST must be JSON: a cross-site form can only send
 * `text/plain`, form or multipart bodies without a preflight.
 */
function csrfRejection(request: Request, corsOrigin: string | undefined): { status: number; message: string } | null {
  if (request.method === 'POST') {
    const mediaType = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return { status: 415, message: 'Artifacts writes must send Content-Type: application/json' };
    }
  }
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin !== null && origin === corsOrigin) {
    return null;
  }
  // `same-origin` from the browser also covers a proxy in front that rewrote the request URL.
  if (site === 'same-origin') {
    return null;
  }
  if (origin !== null ? origin !== new URL(request.url).origin : site !== null && site !== 'none') {
    return { status: 403, message: 'Cross-site Artifacts writes are refused (set corsOrigin for a trusted app origin)' };
  }
  return null;
}

/** Every Artifacts request body is a small JSON object; this leaves plenty of room. */
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** The body, or `null` once it is over `max` bytes (read no further). */
async function readBodyCapped(request: Request, max: number): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (declared > max) {
    return null;
  }
  if (!request.body) {
    return new ArrayBuffer(0);
  }
  const { bytes } = await readStreamCapped(request.body, max);
  return bytes ? bytes.buffer : null;
}

/**
 * The answer without `result[key]`: the git write `token` that create, fork
 * and import answer, or a namespace's `repo_count`. Fails closed (502) on an
 * answer that is not an object read from an envelope, since that may hold the key.
 */
function withoutResultKey(res: TransportResponse<unknown>, key: 'token' | 'repo_count'): TransportResponse<unknown> | Response {
  if (res.withoutEnvelope || typeof res.data !== 'object' || res.data === null || Array.isArray(res.data)) {
    return jsonError(502, 'Artifacts sent a response the proxy could not read');
  }
  if (!(key in res.data)) {
    return res;
  }
  return { ...res, data: Object.fromEntries(Object.entries(res.data).filter(([name]) => name !== key)) };
}

function isRepoInfo(value: unknown): value is ArtifactRepo {
  return typeof value === 'object' && value !== null && 'name' in value;
}

function isRepoList(value: unknown): value is Array<ArtifactRepo> {
  return Array.isArray(value) && value.every(isRepoInfo);
}

/** The two handlers, named in setup errors and server logs. */
type ProxyName = 'createArtifactsHandler' | 'handleArtifacts';

/**
 * A policy hook (`authorize`, `allowImport`, `filterRepos`, `filterNamespaces`)
 * threw, rejected or returned the wrong type. The request is refused with a
 * body that says nothing about the error; the error goes to the server log.
 */
function policyHookFailed(who: ProxyName, hook: string, error: unknown, status: number, cors: CorsHeaders | null = null): Response {
  // oxlint-disable-next-line no-console -- the response hides the error, so this is the only trace of it.
  console.error(`${who}: ${hook} failed, so the request was refused (${status})`, error);
  return jsonError(status, 'The Artifacts proxy could not check access for this request', cors);
}

/** Runs a policy hook; a throw or rejection comes back as `{ failed }`. */
async function runPolicyHook<T>(run: () => T | Promise<T>): Promise<{ value: T } | { failed: unknown }> {
  try {
    return { value: await run() };
  } catch (error) {
    return { failed: error };
  }
}

/** How long `filterRepos` reuses a repo's info on reads by name. */
const REPO_INFO_TTL_MS = 30_000;
const REPO_INFO_MAX_ENTRIES = 1000;

/** Repo info for `filterRepos` on reads by name, keyed `namespace/repo`. */
type RepoInfoCache = LruCache<string, { info: ArtifactRepo; until: number }>;

const newRepoInfoCache = (): RepoInfoCache => new LruCache(REPO_INFO_MAX_ENTRIES);

/**
 * The repo a request reads, deletes or hands out access to, which `filterRepos`
 * must keep: every GET by repo name, deleting a repo, a fork's source, and
 * every token route (mint, list, revoke). Creating a repo under a hidden name
 * (create, import, from-template, fork target) is left to Artifacts' 409.
 */
function repoFilterReposKeeps(parsed: ParsedArtifactsRequest, route: ParsedArtifactsRoute): string | undefined {
  if (parsed.resource === 'tokens') {
    return route.repo;
  }
  return (parsed.method === 'GET' || parsed.resource === 'repo' || parsed.resource === 'fork') && 'repo' in parsed ? parsed.repo : undefined;
}

/** What every read by name answers for a repo `filterRepos` hides, and for a missing one, so the two look the same. */
const repoNotFound = (): Response => jsonError(404, 'Repository not found', null, 10_200);

/** Upstream pages `filterRepos` may read for one request while each one filters to nothing. */
const FILTER_REPOS_MAX_PAGES = 5;
/** Default upstream limits for filtered lists when the caller omits `?limit=`, so REST answers in cursor mode instead of offset metadata without a cursor. */
const DEFAULT_FILTERED_REPOS_LIMIT = 50;
const DEFAULT_FILTERED_NAMESPACES_LIMIT = 100;

type ResultInfo = NonNullable<CloudflareEnvelope<unknown>['result_info']>;

/**
 * Paging info for a list trimmed to `visible`, with no number that counts
 * hidden items: `count` is the visible items, and `total_count` and
 * `total_pages` are gone. `has_more` and the cursor say whether the upstream
 * may have more: with a `limit`, while its page was full; without one (a
 * caller other than the SDK), whenever it sent a cursor.
 */
function visiblePaging(info: ResultInfo | undefined, upstreamItems: number, visible: number, limit: number | undefined): ResultInfo {
  const cursor = info?.cursor;
  const upstreamHasMore =
    cursor !== undefined && cursor !== '' && info?.has_more !== false && (limit === undefined || (info?.count ?? upstreamItems) >= limit);
  const paging: ResultInfo = { count: visible, has_more: upstreamHasMore };
  if (upstreamHasMore) {
    paging.cursor = cursor;
  }
  if (info?.page !== undefined) {
    paging.page = info.page;
  }
  if (info?.per_page !== undefined) {
    paging.per_page = info.per_page;
  }
  return paging;
}

/**
 * The repo list after `filterRepos`. A page it empties is followed to the next
 * upstream page (at most `FILTER_REPOS_MAX_PAGES`), so a caller is not shown
 * an empty list while later pages hold repos it may see. `search` is applied
 * here, after the filter, and never sent upstream (`query` has none), so which
 * hidden repos match it cannot show in the cursor or counts (`visiblePaging`).
 * Fails closed (502) on every page: a list it cannot read, or a filter that
 * throws, is never passed on.
 */
async function filterRepoList(
  who: ProxyName,
  first: TransportResponse<unknown>,
  request: Request,
  route: FilterReposRoute,
  limit: number | undefined,
  search: string | undefined,
  callerCursor: string | undefined,
  filter: NonNullable<ArtifactsHandlerOptions['filterRepos']>,
  nextPage: (cursor: string, limit?: number) => Promise<TransportResponse<unknown>>
): Promise<TransportResponse<unknown> | Response> {
  const term = normalizeSearchTerm(search);
  if (term) {
    // Run `filterRepos` before matching and paging so hidden repos never affect
    // items, `total_count`, `has_more`, or cursors. Bounded like binding/REST scans.
    const matches: Array<ArtifactRepo> = [];
    const seen = new Set<string>();
    let scanned = 0;
    let current = first;
    for (;;) {
      const list = current.data;
      if (!isRepoList(list)) {
        return jsonError(502, 'Artifacts sent a repo list the proxy could not read');
      }
      scanned += list.length;
      if (scanned > LIST_SCAN_MAX_REPOS) {
        return jsonError(413, `Searching filtered repos reads at most ${LIST_SCAN_MAX_REPOS} repos; this namespace has more.`);
      }
      const filtered = await runPolicyHook(() => filter(request, list, { ...route }));
      if ('failed' in filtered || !Array.isArray(filtered.value)) {
        return policyHookFailed(who, 'filterRepos', 'failed' in filtered ? filtered.failed : new TypeError('filterRepos returned no array'), 502);
      }
      for (const repo of filtered.value) {
        if (matchesRepoSearch(repo, term)) {
          matches.push(repo);
        }
      }
      const cursor = current.resultInfo?.cursor;
      if (list.length === 0 || current.resultInfo?.has_more === false || !cursor || seen.has(cursor)) {
        break;
      }
      seen.add(cursor);
      request.signal.throwIfAborted();
      current = await nextPage(cursor);
    }
    return pageRepoMatches(matches, limit, callerCursor);
  }
  const readVisible = async (start: TransportResponse<unknown>, pageLimit: number | undefined) => {
    let current = start;
    for (let page = 1; ; page++) {
      const list = current.data;
      if (!isRepoList(list)) {
        return jsonError(502, 'Artifacts sent a repo list the proxy could not read');
      }
      const filtered = await runPolicyHook(() => filter(request, list, { ...route }));
      if ('failed' in filtered || !Array.isArray(filtered.value)) {
        return policyHookFailed(who, 'filterRepos', 'failed' in filtered ? filtered.failed : new TypeError('filterRepos returned no array'), 502);
      }
      const visible = filtered.value;
      const info = visiblePaging(current.resultInfo, list.length, visible.length, pageLimit);
      if (visible.length > 0 || info.cursor === undefined || page >= FILTER_REPOS_MAX_PAGES) {
        return { data: visible, resultInfo: info };
      }
      current = await nextPage(info.cursor, pageLimit);
    }
  };
  const result = await readVisible(first, limit);
  if (!('data' in result) || result.data.length === 0 || result.resultInfo.cursor === undefined) {
    return result;
  }
  // The upstream may have more (REST sends a cursor on an exact full last page,
  // and the rest may be hidden): look one visible repo ahead so `has_more` is exact.
  const ahead = await readVisible(await nextPage(result.resultInfo.cursor, 1), 1);
  if (!('data' in ahead)) {
    return ahead;
  }
  if (ahead.data.length > 0) {
    return result;
  }
  const { cursor: _end, ...paging } = result.resultInfo;
  // Only hidden repos in the pages read ahead: go on after them, or stop.
  return { data: result.data, resultInfo: ahead.resultInfo.cursor === undefined ? { ...paging, has_more: false } : { ...paging, cursor: ahead.resultInfo.cursor } };
}

function isNamespaceList(value: unknown): value is Array<ArtifactNamespace> {
  return Array.isArray(value) && value.every((item) => typeof item === 'object' && item !== null && 'namespace' in item);
}

/** A namespace without `repo_count`: with `filterRepos` it would count repos the caller may not see. */
function withoutRepoCount(namespace: ArtifactNamespace): ArtifactNamespace {
  const { repo_count: _hidden, ...rest } = namespace;
  return rest;
}

/**
 * The namespace list after `filterNamespaces`, with paging info that counts
 * only what the caller sees (`visiblePaging`), and without each `repo_count`
 * when `filterRepos` trims repo lists.
 */
async function filterNamespaceList(
  who: ProxyName,
  res: TransportResponse<unknown>,
  request: Request,
  route: ParsedArtifactsRoute,
  limit: number | undefined,
  filter: ArtifactsHandlerOptions['filterNamespaces'],
  hideRepoCounts: boolean
): Promise<TransportResponse<unknown> | Response> {
  const list = res.data;
  // Fail closed: a list it cannot read is not passed on unfiltered.
  if (!isNamespaceList(list)) {
    return jsonError(502, 'Artifacts sent a namespace list the proxy could not read');
  }
  let visible = list;
  if (filter) {
    const filtered = await runPolicyHook(() => filter(request, list, { ...route }));
    if ('failed' in filtered || !Array.isArray(filtered.value)) {
      return policyHookFailed(who, 'filterNamespaces', 'failed' in filtered ? filtered.failed : new TypeError('filterNamespaces returned no array'), 502);
    }
    visible = filtered.value;
  }
  return {
    data: hideRepoCounts ? visible.map(withoutRepoCount) : visible,
    resultInfo: filter ? visiblePaging(res.resultInfo, list.length, visible.length, limit) : res.resultInfo,
  };
}

/** Artifacts' 10101 message, for a repo name the handler reads from the body. */
function invalidRepoName(field: string, value: string | undefined): string {
  return value === undefined
    ? `Invalid repo name: the body needs "${field}". ${REPO_NAME_RULE}`
    : `Invalid repo name "${value}" in "${field}". ${REPO_NAME_RULE}`;
}

/** An error the handler makes itself. `code` 0 means no Artifacts error code, as for Artifacts' own plain 404s. */
function jsonError(status: number, message: string, cors: CorsHeaders | null = null, code = 0): Response {
  // These echo the request's method and path.
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  applyCors(headers, cors);
  return new Response(
    JSON.stringify({
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    }),
    { status, headers }
  );
}

const HANDLER_OPTION_KEYS = [
  'accountId',
  'apiToken',
  'apiBaseUrl',
  'fetch',
  'refsFallback',
  'namespaces',
  'transport',
  'basePath',
  'authorize',
  'corsOrigin',
  'corsAllowHeaders',
  'corsCredentials',
  'allowAccountRoutes',
  'allowTemplateUrl',
  'allowImport',
  'maxTokenTtlSeconds',
  'returnRepoTokens',
  'filterRepos',
  'filterNamespaces',
  'maxBodyBytes',
  'cacheImmutableObjects',
];

const PROXY_GUIDE = 'https://github.com/cloudflare/artifacts-sdk/blob/main/docs/guides/proxy-worker.md';

function describeValue(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value;
}

function fail(who: string, message: string, section: string): never {
  throw new TypeError(`${who}: ${message}. See ${PROXY_GUIDE}#${section}`);
}

/** The check a rule map compiles to; throws a `TypeError` unless every key is a route and method and every value a rule. */
function compileAuthorize(authorize: AuthorizeRules | ReadAuthorizeRules, who: string): AuthorizeCheck {
  if (typeof authorize === 'function') {
    fail(who, '`authorize` takes a rule map, not a function: { repo: { GET: (request, route) => …, DELETE: false }, … }. Reuse one function across rules, or check the whole request in your Worker before calling the handler', '2-write-authorize');
  }
  if (typeof authorize !== 'object' || authorize === null || Array.isArray(authorize)) {
    fail(who, `\`authorize\` is required: a rule for each route and method ({ repo: { GET: …, DELETE: … }, … }), each true, false or a function (request, route), not ${describeValue(authorize)}`, '2-write-authorize');
  }
  const rules: RuntimeRules = authorize;
  const problem = authorizeRulesProblem(rules);
  if (problem) {
    fail(who, problem, '2-write-authorize');
  }
  return (request, route) => {
    const forResource = Object.hasOwn(rules, route.resource) ? rules[route.resource] : undefined;
    if (forResource === false) {
      return false;
    }
    const rule = forResource && Object.hasOwn(forResource, route.method) ? forResource[route.method] : undefined;
    if (typeof rule === 'function') {
      return rule(request, route);
    }
    return rule ?? { allowed: false, message: `This proxy's authorize rules do not list ${route.method} ${route.resource}` };
  };
}

/** The handler options apart from `authorize`, which each handler compiles itself (per upstream, so `'accountId' in options` still narrows). */
type ProxyOptions = ArtifactsHandlerOptions extends infer O ? (O extends unknown ? Omit<O, 'authorize'> : never) : never;

/**
 * Throws a `TypeError` when a required option is missing or the wrong type, so
 * a handler built without an upstream fails when the Worker starts, not on the
 * first request.
 */
function assertHandlerSetup(options: ProxyOptions, who: string): void {
  if ('transport' in options && 'refsFallback' in options) {
    throw new TypeError('Set refsFallback on the transport when providing a custom transport');
  }
  for (const hook of ['filterRepos', 'filterNamespaces'] as const) {
    if (options[hook] !== undefined && typeof options[hook] !== 'function') {
      fail(who, `\`${hook}\` must be a function (request, list, route) that returns the visible items, not ${describeValue(options[hook])}`, '2-write-authorize');
    }
  }
  const numbers = [
    ['maxTokenTtlSeconds', MIN_TOKEN_TTL_SECONDS, MAX_TOKEN_TTL_SECONDS, '3-keep-git-tokens-short-and-revoke-them-when-you-remove-someone'],
    ['maxBodyBytes', 1, Number.MAX_SAFE_INTEGER, '2-write-authorize'],
  ] as const;
  for (const [key, min, max, section] of numbers) {
    const value = options[key];
    // `Number(env.X)` with the variable unset is NaN, which would turn the cap off.
    if (value !== undefined && !(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max)) {
      fail(who, `\`${key}\` must be a whole number from ${min}${max === Number.MAX_SAFE_INTEGER ? ' up' : ` to ${max}`}, not ${typeof value === 'number' ? String(value) : describeValue(value)}`, section);
    }
  }
  const templateProblem = options.allowTemplateUrl === undefined ? null : allowTemplateUrlProblem(options.allowTemplateUrl);
  if (templateProblem) {
    fail(who, `\`allowTemplateUrl\` ${templateProblem}`, '2-write-authorize');
  }
  if (options.allowImport !== undefined && typeof options.allowImport !== 'boolean' && typeof options.allowImport !== 'function') {
    fail(who, `\`allowImport\` must be true, false or a function (url) => boolean, not ${describeValue(options.allowImport)}`, '2-write-authorize');
  }
  const upstreams = (['namespaces', 'accountId', 'transport'] as const).filter((key) => key in options);
  if (upstreams.length !== 1) {
    fail(
      who,
      `pass exactly one upstream: \`namespaces\` (Workers bindings), \`accountId\` with \`apiToken\`, or \`transport\`; got ${upstreams.length === 0 ? 'none' : upstreams.map((key) => `\`${key}\``).join(' and ')}`,
      '1-mount-the-handler'
    );
  }
  if ('accountId' in options) {
    for (const key of ['accountId', 'apiToken'] as const) {
      if (typeof options[key] !== 'string' || options[key] === '') {
        fail(who, `\`${key}\` must be a non-empty string, not ${options[key] === '' ? 'an empty string' : describeValue(options[key])}`, '1-mount-the-handler');
      }
    }
  }
  if ('namespaces' in options) {
    const { namespaces } = options;
    if (typeof namespaces !== 'object' || namespaces === null || Array.isArray(namespaces) || Object.keys(namespaces).length === 0) {
      fail(who, '`namespaces` must map at least one namespace name to its binding, such as { \'acme-agents\': env.ARTIFACTS }', '1-mount-the-handler');
    }
    for (const [name, binding] of Object.entries(namespaces)) {
      if (typeof binding !== 'object' || binding === null) {
        fail(who, `\`namespaces['${name}']\` is ${describeValue(binding)}, not a binding; check the binding name in your Wrangler config`, '1-mount-the-handler');
      }
    }
  }
  if ('transport' in options && typeof options.transport?.request !== 'function') {
    fail(who, '`transport` must be an SDK transport, an object with a request() method', '1-mount-the-handler');
  }
}

/**
 * Throws a `TypeError` at setup for an option it does not know (so a misspelt
 * `filterRepos` cannot be ignored), and for a missing or wrong-typed required
 * one: `authorize`, and exactly one upstream.
 */
export function createArtifactsHandler(
  options: ArtifactsHandlerOptions
): (request: Request) => Promise<Response> {
  assertKnownOptions('createArtifactsHandler', options, HANDLER_OPTION_KEYS);
  const authorize = compileAuthorize(options.authorize, 'createArtifactsHandler');
  assertHandlerSetup(options, 'createArtifactsHandler');
  return createProxy(options, authorize, 'createArtifactsHandler');
}

/** A 405 from the read-only `handleArtifacts`; `allow` is what the route would take from it. */
function readOnlyRefusal(message: string, allow: string): Response {
  const res = jsonError(405, `This Artifacts proxy is read-only (handleArtifacts): ${message}. Use createArtifactsHandler with authorize for writes and tokens`);
  res.headers.set('Allow', allow);
  return res;
}

/** What `handleArtifacts` adds to the shared proxy. */
interface ProxyInternals {
  /** The name the policy hooks see for `_default`. */
  defaultAlias?: string;
  /** The repo info cache for a namespace's binding; without it the proxy keeps one of its own. */
  repoInfoCache?: (namespace: string) => RepoInfoCache | undefined;
  /** The paths route's engine for a namespace's binding; without it the proxy keeps one of its own. */
  pathsEngine?: (namespace: string) => ArtifactsEffectClient | undefined;
}

/** The proxy both handlers share; `handleArtifacts` answers only GET, and no token route. */
function createProxy(options: ProxyOptions, authorize: AuthorizeCheck, who: ProxyName, { defaultAlias, repoInfoCache, pathsEngine }: ProxyInternals = {}): (request: Request) => Promise<Response> {
  const readOnly = who === 'handleArtifacts';
  const basePath = (options.basePath ?? '').replace(/\/$/, '');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const cors: CorsHeaders | null = options.corsOrigin
    ? {
        origin: options.corsOrigin,
        allowHeaders: ['Authorization', 'Content-Type', ...(options.corsAllowHeaders ?? [])].join(', '),
        credentials: options.corsCredentials === true,
      }
    : null;
  const upstream: ArtifactsTransport =
    'accountId' in options
      ? createCloudflareTransport({
          accountId: options.accountId,
          apiToken: options.apiToken,
          baseUrl: options.apiBaseUrl,
          fetch: options.fetch,
          refsFallback: options.refsFallback,
        })
      : 'namespaces' in options
        ? createBindingTransport({ namespaces: options.namespaces, fetch: options.fetch, refsFallback: options.refsFallback })
        : options.transport;
  const forwardTemplates = options.allowTemplateUrl ? serveTemplates(upstream, options.allowTemplateUrl) : null;
  const hideRepoCounts = options.filterRepos !== undefined;
  const ownRepoInfo = repoInfoCache ? undefined : newRepoInfoCache();
  const repoInfoCacheFor = repoInfoCache ?? (() => ownRepoInfo);
  let ownPathsEngine: ArtifactsEffectClient | undefined;
  const pathsEngineFor = (namespace: string) => pathsEngine?.(namespace) ?? (ownPathsEngine ??= filePathsEngine(upstream));

  /**
   * The repo's info for `filterRepos`: from the cache unless `fresh`, else one
   * upstream read, kept for `REPO_INFO_TTL_MS`. `info` is `null` when the repo is missing.
   */
  async function readRepoInfo(namespace: string, repo: string, signal: AbortSignal, fresh: boolean): Promise<{ info: ArtifactRepo | null } | Response> {
    const key = `${namespace}/${repo}`;
    const cache = repoInfoCacheFor(namespace);
    const hit = fresh ? undefined : cache?.get(key);
    if (hit && hit.until > Date.now()) {
      return { info: hit.info };
    }
    let res: TransportResponse<unknown>;
    try {
      res = await upstream.request({ method: 'GET', path: artifactsPath(['namespaces', namespace, 'repos', repo]), signal });
    } catch (error) {
      if (error instanceof ArtifactsError && error.status === 404) {
        return { info: null };
      }
      throw error;
    }
    const info = res.data;
    // Fail closed: repo info it cannot read is not taken as visible.
    if (!isRepoInfo(info) || info.name !== repo) {
      return jsonError(502, 'Artifacts sent repo info the proxy could not read');
    }
    cache?.set(key, { info, until: Date.now() + REPO_INFO_TTL_MS });
    return { info };
  }

  /** `null` when `filterRepos` keeps the repo a read names, else the response that refuses it. */
  async function refuseHiddenRepo(request: Request, route: FilterReposRoute, info: ArtifactRepo | null, filter: NonNullable<ArtifactsHandlerOptions['filterRepos']>): Promise<Response | null> {
    if (!info) {
      return repoNotFound();
    }
    const filtered = await runPolicyHook(() => filter(request, [info], { ...route }));
    if ('failed' in filtered || !Array.isArray(filtered.value)) {
      return policyHookFailed(who, 'filterRepos', 'failed' in filtered ? filtered.failed : new TypeError('filterRepos returned no array'), 502);
    }
    return filtered.value.some((repo) => repo?.name === info.name) ? null : repoNotFound();
  }

  /**
   * Reads a request once into what `authorize` sees and what the upstream
   * gets, or the 4xx that stops it first. A POST body is read once, capped,
   * and kept to its route's fields, each of its JSON type.
   */
  async function prepare(request: Request): Promise<PreparedArtifactsRequest | Response> {
    const url = new URL(request.url);
    // `authorize` and the checks below read the first value, a transport the last:
    // `?repo=mine&repo=victim` must not pass as `mine` and act on `victim`.
    const queryKeys = [...url.searchParams.keys()];
    if (new Set(queryKeys).size !== queryKeys.length) {
      return jsonError(400, 'Repeated query parameters in Artifacts request URL', cors);
    }
    // `handleArtifactsRequest` has checked that the path is under `basePath`.
    const subpath = basePath ? url.pathname.slice(basePath.length) || '/' : url.pathname;

    // The path and every query value, checked and read once.
    const parsed = parseArtifactsRequest({ method: request.method, path: subpath, query: Object.fromEntries(url.searchParams) });
    if (!('resource' in parsed)) {
      return parsed.status === 404
        ? jsonError(400, `${UNKNOWN_PROXY_ROUTE}: ${request.method} ${subpath}`, cors)
        : jsonError(parsed.status, parsed.message, cors, parsed.code ?? 0);
    }
    const { method, resource } = parsed;
    if (readOnly && resource === 'tokens') {
      return readOnlyRefusal('token routes are off', '');
    }
    const route = toParsedRoute(parsed);
    if (defaultAlias !== undefined && route.namespace === DEFAULT_NAMESPACE) {
      route.namespace = defaultAlias;
    }
    const takes = policyOf(resource).query?.[method] ?? [];
    const query = Object.fromEntries([...url.searchParams].filter(([key]) => takes.includes(key)));
    if ((resource === 'file' || resource === 'paths') && query.path !== undefined) {
      // Artifacts ignores a leading `/`; without it and empty pieces, `authorize` and upstream get one spelling.
      query.path = query.path.split('/').filter(Boolean).join('/');
      route.filePath = query.path;
    }
    if ((resource === 'file' || resource === 'paths') && query.ref !== undefined) {
      route.ref = query.ref;
    }

    const namespaceListOpen = resource === 'namespaces' && method === 'GET' && options.filterNamespaces !== undefined;
    if (!route.namespace && !options.allowAccountRoutes && !namespaceListOpen) {
      const message =
        resource === 'namespaces' && method === 'GET'
          ? readOnly
            ? "handleArtifacts cannot list namespaces. For listReposAcross('all'), use createArtifactsHandler with filterNamespaces (it trims the list to what the caller may see), or pass the namespaces"
            : 'Listing namespaces is off on this proxy. To list them from a browser, set filterNamespaces (it trims the list to what the caller may see); allowAccountRoutes opens every account-wide route, creating namespaces too'
          : 'Account-wide Artifacts routes are off on this proxy (allowAccountRoutes opens them; keep it for admin tools)';
      return jsonError(403, message, cors);
    }

    // Before `authorize`, so a cookie session cannot be used from another site.
    if (method !== 'GET') {
      const rejection = csrfRejection(request, options.corsOrigin);
      if (rejection) {
        return jsonError(rejection.status, rejection.message, cors);
      }
    }

    // Capped, since this runs before `authorize`. Only a POST reads a body;
    // a DELETE's is neither read nor sent on.
    let body: WriteBody | undefined;
    if (method === 'POST') {
      const read = await readBodyCapped(request, maxBodyBytes);
      if (read === null) {
        return jsonError(413, `Artifacts request body is over ${maxBodyBytes} bytes`, cors);
      }
      const checked = writeBodyOf(read, policyOf(resource).body ?? {});
      if (typeof checked === 'string') {
        return jsonError(400, checked, cors, checked.startsWith('Artifacts request body field') ? 10_100 : 0);
      }
      if (resource === 'namespaces') {
        const invalid = namespaceError(checked.namespace);
        if (invalid) {return jsonError(400, invalid.message, cors, invalid.code);}
      }
      body = checked;
    }

    // Token and create routes name the repo in the body, so `authorize` can check it.
    if (body && (resource === 'tokens' || resource === 'repos')) {
      if (resource === 'tokens') {
        const { scope } = body;
        if (scope !== 'read' && scope !== 'write') {
          return jsonError(400, 'Token requests need a scope: "read" or "write"', cors);
        }
        const maxTtl = options.maxTokenTtlSeconds ?? DEFAULT_MAX_TOKEN_TTL_SECONDS;
        const requested = body.ttl;
        if (requested !== undefined && !(typeof requested === 'number' && Number.isInteger(requested) && requested >= MIN_TOKEN_TTL_SECONDS && requested <= maxTtl)) {
          const message = `Token ttl must be whole seconds from ${MIN_TOKEN_TTL_SECONDS} to ${maxTtl} on this proxy, not ${JSON.stringify(requested)}`;
          return jsonError(400, message, cors, 10_103);
        }
        const ttl = requested ?? ARTIFACTS_DEFAULT_TOKEN_TTL_SECONDS;
        if (ttl > maxTtl) {
          const message = `Token requests need a ttl, in seconds, of at most ${maxTtl} on this proxy (without one Artifacts gives ${ARTIFACTS_DEFAULT_TOKEN_TTL_SECONDS})`;
          return jsonError(400, message, cors, 10_103);
        }
        route.tokenScope = scope;
        route.tokenTtlSeconds = ttl;
        // The lifetime `authorize` sees goes upstream too, even when the caller left it out.
        body.ttl = ttl;
      }
      const field = resource === 'tokens' ? 'repo' : 'name';
      const repo = body[field];
      // Required, so a per-repo `authorize` check cannot be skipped with a
      // missing name, or an odd one that Artifacts might still accept.
      if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
        return jsonError(400, invalidRepoName(field, typeof repo === 'string' ? repo : undefined), cors, 10_101);
      }
      route.repo = repo;
    }

    // A fork creates the repo named in the body; `authorize` checks it as `targetRepo`.
    if (body && resource === 'fork') {
      const { name } = body;
      if (typeof name !== 'string' || !REPO_RE.test(name)) {
        return jsonError(400, invalidRepoName('name', typeof name === 'string' ? name : undefined), cors, 10_101);
      }
      route.targetRepo = name;
    }

    // Revoking names the repo in `?repo=` (the SDK always sends it). Required, so a
    // per-repo `authorize` check cannot be skipped by leaving it out.
    if (method === 'DELETE' && resource === 'tokens') {
      const repo = url.searchParams.get('repo');
      if (!repo || !REPO_RE.test(repo)) {
        return jsonError(400, 'Revoking a token needs ?repo=<repo name>', cors);
      }
      route.repo = repo;
    }

    // With `filterRepos`, the handler searches the visible repos itself (`filterRepoList`).
    // Filtered lists always send an explicit `limit` upstream so REST stays in cursor mode even when a caller omits `?limit=`.
    const { search, cursor: rawCursor, ...withoutSearchAndCursor } = query;
    const filtersRepos = method === 'GET' && resource === 'repos' && options.filterRepos !== undefined;
    const filteredSearch = filtersRepos ? normalizeSearchTerm(search) : undefined;
    const filtersNamespaces = method === 'GET' && resource === 'namespaces' && options.filterNamespaces !== undefined;
    const callerLimit = query.limit === undefined ? undefined : Number(query.limit);
    if (filteredSearch && callerLimit !== undefined && (!Number.isInteger(callerLimit) || callerLimit < 1 || callerLimit > LIST_MAX_LIMIT)) {
      return jsonError(400, `limit must be a whole number from 1 to ${LIST_MAX_LIMIT}`, cors);
    }
    const upstreamQuery: Record<string, string | number | boolean | undefined> = filtersRepos
      ? filteredSearch
        ? { ...withoutSearchAndCursor, limit: LIST_MAX_LIMIT }
        : { ...withoutSearchAndCursor, limit: withoutSearchAndCursor.limit ?? DEFAULT_FILTERED_REPOS_LIMIT }
      : filtersNamespaces
        ? { ...query, limit: query.limit ?? DEFAULT_FILTERED_NAMESPACES_LIMIT }
        : query;
    if (filtersRepos && !filteredSearch && rawCursor !== undefined) {
      upstreamQuery.cursor = rawCursor;
    }
    const bytes = body ? jsonBytes(body) : undefined;
    if (body) {
      route.body = Object.freeze({ ...body });
    }
    return {
      parsed,
      route,
      body,
      search: filteredSearch,
      callerLimit,
      callerCursor: filteredSearch ? rawCursor : undefined,
      upstream: {
        method,
        path: parsed.path,
        query: upstreamQuery,
        body,
        responseType: policyOf(resource).bytes ? 'stream' : 'json',
        signal: request.signal,
      },
      // `authorize` gets a copy of the request it can still read: the bytes sent on.
      authorizeRequest: bytes ? new Request(request.url, { method, headers: request.headers, body: bytes }) : request,
    };
  }

  /** The upstream's answer to an allowed request, after the response rules (repo tokens, `filterRepos`, `filterNamespaces`). */
  async function respond({ parsed, route, upstream: req, body, search, callerLimit, callerCursor, authorizeRequest }: PreparedArtifactsRequest): Promise<TransportResponse<unknown> | Response> {
    const { method, resource } = parsed;
    if (resource === 'from-template') {
      if (!forwardTemplates) {
        return jsonError(403, 'Template URLs are disabled on this proxy (set allowTemplateUrl)');
      }
      return forwardTemplates(parsed.namespace, parsed.repo, body ?? {}, req.signal);
    }
    const namedRepo = options.filterRepos ? repoFilterReposKeeps(parsed, route) : undefined;
    if (options.filterRepos && namedRepo !== undefined && 'namespace' in parsed) {
      // `filterRepos` hides the repo here too. A repo info read is itself that read; DELETE checks fresh info.
      const infoRead = method === 'GET' && resource === 'repo';
      const read = await readRepoInfo(parsed.namespace, namedRepo, req.signal ?? authorizeRequest.signal, infoRead || method === 'DELETE');
      if (!('info' in read)) {
        return read;
      }
      const { info } = read;
      const refusal = await refuseHiddenRepo(authorizeRequest, { ...route, namespace: route.namespace ?? parsed.namespace }, info, options.filterRepos);
      if (refusal) {
        return refusal;
      }
      if (infoRead && info) {
        return { data: info };
      }
    }
    if (resource === 'paths') {
      return serveFilePaths(pathsEngineFor(parsed.namespace), parsed.namespace, parsed.repo, req.query, req.signal);
    }
    const res = await upstream.request(req);
    if (method === 'DELETE' && resource === 'repo') {
      repoInfoCacheFor(parsed.namespace)?.delete(`${parsed.namespace}/${parsed.repo}`);
    }
    if (method === 'POST' && policyOf(resource).repoToken && !options.returnRepoTokens) {
      return withoutResultKey(res, 'token');
    }
    if (method === 'GET' && resource === 'repos' && route.resource === 'repos' && options.filterRepos) {
      return filterRepoList(who, res, authorizeRequest, { ...route, namespace: route.namespace ?? parsed.namespace }, callerLimit, search, callerCursor, options.filterRepos, (cursor, limit) => {
        const query: NonNullable<TransportRequest['query']> = { ...req.query, cursor };
        if (limit !== undefined) {
          query.limit = limit;
        }
        return upstream.request({ ...req, query });
      });
    }
    if (method === 'GET' && resource === 'namespaces' && (options.filterNamespaces || hideRepoCounts)) {
      return filterNamespaceList(who, res, authorizeRequest, route, callerLimit, options.filterNamespaces, hideRepoCounts);
    }
    if (method === 'GET' && resource === 'namespace' && hideRepoCounts) {
      return withoutResultKey(res, 'repo_count');
    }
    return res;
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (basePath && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return jsonError(404, `Not an Artifacts route: ${pathname} is outside ${basePath}`, cors);
    }
    if (readOnly && request.method !== 'GET') {
      return readOnlyRefusal(`it answers GET and HEAD only, not ${request.method}`, 'GET, HEAD');
    }
    if (request.method === 'OPTIONS') {
      const headers = new Headers({ 'Cache-Control': 'private, no-store' });
      applyCors(headers, cors);
      return new Response(null, { status: 204, headers });
    }

    const prepared = await prepare(request);
    if (!('parsed' in prepared)) {
      return prepared;
    }
    const { parsed, route, body, authorizeRequest } = prepared;
    const authorized = await runPolicyHook(() => authorize(authorizeRequest, { ...route }));
    if ('failed' in authorized) {
      return policyHookFailed(who, 'authorize', authorized.failed, 403, cors);
    }
    const verdict = authorized.value;
    if (isResponseObject(verdict)) {
      const headers = new Headers(verdict.headers);
      headers.set('Cache-Control', 'private, no-store');
      applyCors(headers, cors);
      return new Response(verdict.body, {
        status: verdict.status,
        statusText: verdict.statusText,
        headers,
      });
    }
    // Only an explicit yes: `undefined` (a missing return) or `{ allowed: 'yes' }` is a no.
    const allowed = verdict === true || (typeof verdict === 'object' && verdict !== null && verdict.allowed === true);
    if (!allowed) {
      const denial = typeof verdict === 'object' && verdict !== null ? verdict : undefined;
      const status = denial?.status !== undefined && Number.isInteger(denial.status) && denial.status >= 400 && denial.status <= 599 ? denial.status : 403;
      const message =
        denial?.message
          ? denial.message
          : 'Forbidden by Artifacts proxy authorization policy';
      return jsonError(status, message, cors);
    }

    if (parsed.resource === 'import' && options.allowImport !== true) {
      const importUrl = typeof body?.url === 'string' ? body.url : '';
      const check = options.allowImport;
      const allowedUrl = typeof check === 'function' ? await runPolicyHook(() => check(importUrl)) : { value: false };
      if ('failed' in allowedUrl) {
        return policyHookFailed(who, 'allowImport', allowedUrl.failed, 403, cors);
      }
      if (allowedUrl.value !== true) {
        return jsonError(
          403,
          'Importing a URL is disabled on this proxy; use createFromTemplate with allowTemplateUrl (or set allowImport)',
          cors
        );
      }
    }

    let upstreamRes: Response;
    try {
      const answer = await respond(prepared);
      // In the try: `Headers` throws on a transport's header value it cannot carry.
      upstreamRes = 'data' in answer ? render(answer, policyOf(parsed.resource).bytes === true, parsed.method) : answer;
    } catch (error) {
      upstreamRes = errorResponse(who, error);
    }

    // The answer's own headers, from this list only; caching, CORS and content policy are the handler's.
    const responseHeaders = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstreamRes.headers.get(name);
      if (value !== null) {
        responseHeaders.set(name, value);
      }
    }
    // The bytes of a hash never change, but who may read them does.
    responseHeaders.set(
      'Cache-Control',
      upstreamRes.ok && policyOf(parsed.resource).immutable && options.cacheImmutableObjects
        ? 'private, max-age=31536000, immutable'
        : 'private, no-store'
    );
    // Every answer: a repo file (HTML, SVG) must not run script on this origin.
    responseHeaders.set('X-Content-Type-Options', 'nosniff');
    responseHeaders.set('Content-Security-Policy', "default-src 'none'; sandbox");
    applyCors(responseHeaders, cors);

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: responseHeaders,
    });
  }

  return async function handleArtifactsRequest(request: Request): Promise<Response> {
    if (request.method !== 'HEAD') {
      return handle(request);
    }
    const res = await handle(new Request(request, { method: 'GET' }));
    await res.body?.cancel();
    return new Response(null, res);
  };
}

/**
 * Options for `handleArtifacts`. Pass `binding`, `bindings` or both.
 *
 * Without `authorize`, anyone who can reach the route can read every repo in
 * these bindings: mount it behind your app's own access check.
 */
export interface HandleArtifactsOptions extends RefsPolicy {
  /**
   * The binding for requests without a namespace: the client's and the
   * loaders' default, sent as `/namespaces/_default/…`.
   */
  binding?: ArtifactsWorkerBinding;
  /**
   * Bindings keyed by namespace name (`{ acme: env.ACME }`). A request for a
   * name not here gets a 404.
   */
  bindings?: Record<string, ArtifactsWorkerBinding>;
  /**
   * Optional: without it every read is allowed. A rule map as in
   * `createArtifactsHandler`, but it only sees reads (`method` is `'GET'`,
   * a HEAD too), so `ReadAuthorizeRules` has only `GET` rules. A function
   * throws a `TypeError`.
   * `route.namespace` is `'_default'` for the default binding, or its name
   * when the same binding is also in `bindings`.
   */
  authorize?: ReadAuthorizeRules;
  /** Mount prefix, such as `/api/artifacts`, as in `createArtifactsHandler`. Defaults to `''`. */
  basePath?: string;
  /**
   * Trims repo lists to what this caller may see, and answers 404 for a read
   * by name of a repo it drops, as in `createArtifactsHandler`. The repo info
   * it checks is kept for 30 s per binding.
   */
  filterRepos?: ArtifactsHandlerOptions['filterRepos'];
}

const HANDLE_OPTION_KEYS = ['binding', 'bindings', 'authorize', 'basePath', 'filterRepos', 'refsFallback'];

/** One paths engine per binding and name, so each tree's file list outlives the request. */
const bindingPathsEngines = new WeakMap<ArtifactsWorkerBinding, Map<string, ArtifactsEffectClient>>();

function pathsEngineOf(binding: ArtifactsWorkerBinding, namespace: string, fallback: 'none' | 'git'): ArtifactsEffectClient {
  let byName = bindingPathsEngines.get(binding);
  if (!byName) {
    byName = new Map();
    bindingPathsEngines.set(binding, byName);
  }
  const key = `${fallback}:${namespace}`;
  let engine = byName.get(key);
  if (!engine) {
    engine = filePathsEngine(bindingTransportFor(binding, namespace, fallback));
    byName.set(key, engine);
  }
  return engine;
}

/** One binding transport per binding and name, so its refs read tokens (where a binding has no `listRefs`) outlive the request. */
const bindingTransports = new WeakMap<ArtifactsWorkerBinding, Map<string, ArtifactsTransport>>();

function bindingTransportFor(binding: ArtifactsWorkerBinding, namespace: string, fallback: 'none' | 'git'): ArtifactsTransport {
  let byName = bindingTransports.get(binding);
  if (!byName) {
    byName = new Map();
    bindingTransports.set(binding, byName);
  }
  const key = `${fallback}:${namespace}`;
  let transport = byName.get(key);
  if (!transport) {
    transport = createBindingTransport({ namespaces: { [namespace]: binding }, refsFallback: fallback });
    byName.set(key, transport);
  }
  return transport;
}

function assertBindings(options: HandleArtifactsOptions): void {
  const who = 'handleArtifacts';
  if ('binding' in options && (typeof options.binding !== 'object' || options.binding === null)) {
    fail(who, `\`binding\` is ${describeValue(options.binding)}, not a binding; check the binding name in your Wrangler config`, '1-mount-the-handler');
  }
  const { bindings } = options;
  if (bindings !== undefined && (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings))) {
    fail(who, '`bindings` must map namespace names to bindings, such as { acme: env.ACME }', '1-mount-the-handler');
  }
  for (const [name, binding] of Object.entries(bindings ?? {})) {
    if (!NAMESPACE_NAME_RE.test(name)) {
      fail(who, `\`bindings['${name}']\`: not a namespace name (a letter or digit, then letters, digits, ".", "_" or "-")`, '1-mount-the-handler');
    }
    if (typeof binding !== 'object' || binding === null) {
      fail(who, `\`bindings['${name}']\` is ${describeValue(binding)}, not a binding; check the binding name in your Wrangler config`, '1-mount-the-handler');
    }
  }
  if (options.binding === undefined && Object.keys(bindings ?? {}).length === 0) {
    fail(who, 'pass `binding` (the default namespace), `bindings` ({ name: binding }), or both', '1-mount-the-handler');
  }
}

const allowEveryRead = (): true => true;

/** One repo info cache per binding, so `filterRepos` on reads by name reuses it across requests. */
const repoInfoCaches = new WeakMap<ArtifactsWorkerBinding, RepoInfoCache>();

function repoInfoCacheOf(binding: ArtifactsWorkerBinding): RepoInfoCache {
  let cache = repoInfoCaches.get(binding);
  if (!cache) {
    cache = newRepoInfoCache();
    repoInfoCaches.set(binding, cache);
  }
  return cache;
}

/**
 * Answers one request from Workers bindings, read-only: the one-line Worker
 * route for a repo browser.
 *
 * Mount this behind your app's own access check. Without `authorize`, anyone
 * who can reach the route can read every repo in these bindings.
 *
 * `return handleArtifacts(request, { binding: env.ARTIFACTS, basePath: '/api/artifacts' })`
 *
 * It answers GET and HEAD reads only (HEAD as GET without the body): any other
 * method, and every token route, gets a 405 that says so. It keeps the rest
 * of `createArtifactsHandler`'s guarantees: path checks, `filterRepos` before
 * any count, error text kept on the server, `nosniff` and a sandboxing CSP,
 * and no credentials sent to the browser. Building it per request is cheap;
 * caches are kept per binding. A bad option throws a `TypeError`.
 */
export async function handleArtifacts(request: Request, options: HandleArtifactsOptions): Promise<Response> {
  assertKnownOptions('handleArtifacts', options, HANDLE_OPTION_KEYS);
  assertBindings(options);
  const { binding, bindings = {}, authorize, refsFallback, ...rest } = options;
  const fallback = refsFallbackOf({ refsFallback });
  const bindingOf = (namespace: string) => (namespace === DEFAULT_NAMESPACE ? binding : Object.hasOwn(bindings, namespace) ? bindings[namespace] : undefined);
  const transport: ArtifactsTransport = {
    request(req) {
      const parsed = parseArtifactsRequest(req);
      if (!('resource' in parsed)) {
        throw parsed;
      }
      const namespace = 'namespace' in parsed ? parsed.namespace : '';
      const target = bindingOf(namespace);
      if (!target) {
        const message = namespace === DEFAULT_NAMESPACE ? 'This proxy has no default Artifacts binding' : `No Artifacts binding is configured for namespace "${namespace}"`;
        throw createArtifactsError(message, 404, [{ code: 10_200, message }]);
      }
      return bindingTransportFor(target, namespace, fallback).request(req);
    },
  };
  const check = authorize === undefined ? allowEveryRead : compileAuthorize(authorize, 'handleArtifacts');
  const proxyOptions: ProxyOptions = { ...rest, transport };
  assertHandlerSetup(proxyOptions, 'handleArtifacts');
  // One binding under two names gets one policy: `authorize` sees its name for `_default` too.
  const defaultAlias = Object.keys(bindings).find((name) => bindings[name] === binding);
  const proxy = createProxy(proxyOptions, check, 'handleArtifacts', {
    defaultAlias,
    repoInfoCache: (namespace) => {
      const target = bindingOf(namespace);
      return target && repoInfoCacheOf(target);
    },
    pathsEngine: (namespace) => {
      const target = bindingOf(namespace);
      return target && pathsEngineOf(target, namespace, fallback);
    },
  });
  return proxy(request);
}
