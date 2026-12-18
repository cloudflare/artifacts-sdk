# Proxy from a Worker with `authorize`

Serve Artifacts to your browser app from a Worker, so tokens stay on the
server and every request passes your own access check.

## Before you begin

- A Worker with an Artifacts binding. In `wrangler.jsonc`:

  ```jsonc
  { "artifacts": [{ "binding": "ARTIFACTS", "namespace": "acme-agents" }] }
  ```

  A binding is fixed to one namespace and needs no API token. To try it on
  your machine first, see [Run against the local simulator](local-simulator.md).
- Or, without a binding: an account ID and an API token with Artifacts Read
  (and Edit for writes), stored as Worker secrets.

## 1. Mount the handler

```ts
import { createArtifactsHandler } from '@cloudflare/artifacts/server';
import type { ArtifactsHandlerOptions, ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';

interface Env {
  ARTIFACTS: ArtifactsWorkerBinding;
}

// One handler per binding: built once, it keeps each tree's file list (and on the
// local simulator its refs() read tokens). Every other request is forwarded.
const handlers = new WeakMap<ArtifactsWorkerBinding, (request: Request) => Promise<Response>>();
function handlerFor(env: Env) {
  let handler = handlers.get(env.ARTIFACTS);
  if (!handler) {
    handler = createHandler(env, authorize);
    handlers.set(env.ARTIFACTS, handler);
  }
  return handler;
}

// Your handler options, in one place (section 3 builds a handler with another `authorize`).
function createHandler(env: Env, authorize: ArtifactsHandlerOptions['authorize']) {
  return createArtifactsHandler({
    namespaces: { 'acme-agents': env.ARTIFACTS },
    basePath: '/api/artifacts',
    authorize,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith('/api/artifacts/')) {
      return new Response('Not found', { status: 404 });
    }
    return handlerFor(env)(request);
  },
};
```

With an API token instead of a binding, pass
`{ accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_ARTIFACTS_TOKEN }` in place
of `namespaces`. Pass exactly one of `namespaces`, `accountId` with `apiToken`,
or `transport`. Without one, or with a binding that is `undefined` (a typo in
the Wrangler binding name), `createArtifactsHandler` throws a `TypeError`
when it is called, not on the first request.

## Read-only one-liner: `handleArtifacts`

Mount it behind your app's own access check. Without `authorize`, anyone who
can reach the route can read every repo in these bindings.

```ts
import { handleArtifacts } from '@cloudflare/artifacts/server';

export default {
  fetch(request: Request, env: Env) {
    return handleArtifacts(request, {
      binding: env.ARTIFACTS,
      bindings: { 'acme-agents': env.ARTIFACTS },
      basePath: '/api/artifacts',
    });
  },
};
```

- **Read-only**: answers `GET` and `HEAD` reads only. Any write or token route
  gets a 405 that says so.
- **Native refs only**. Set `refsFallback: 'none'` to require native ref
  listing. If the upstream cannot list refs, the read fails with 503.
  The default `'git'` may mint a short-lived read token to fetch Git
  `info/refs`, even for an incoming GET. This option works on both
  handlers with built-in upstreams and on both server transports. When
  supplying a custom transport, set its policy where you create it.
- **Optional `authorize`**: `authorize` is optional on `handleArtifacts` (it
  stays required on `createArtifactsHandler`). Pass `authorize` and
  `filterRepos` whenever access is checked inside the route rather than in
  surrounding middleware. As a rule map (`ReadAuthorizeRules`, see section 2)
  it has only `GET` rules, one for each resource it reads, or `false`.
  TypeScript rejects write keys in a read-only map; plain JavaScript callers
  can set them, but they never run because writes get 405 first.
- **Bindings**: `binding` serves requests with no namespace (`_default`, used
  by `createArtifactsLoaders(client)` when no namespace is set); `bindings`
  maps named namespaces (`{ acme: env.ACME }`). Unknown names answer 404.
  `authorize` and `filterRepos` see `route.namespace` `'_default'` for the
  default binding, or its name when the same binding is also in `bindings`
  (as above, where both see `'acme-agents'`).
- **Safe per request**: caches (each tree's file list, and refs read tokens on
  the local simulator) are kept per binding across requests, so calling
  `handleArtifacts` directly in `fetch` is cheap.

## 2. Write `authorize`

### What `authorize` involves

`authorize` is a rule for each route and method (`AuthorizeRules`). A rule is
`true`, `false`, or a function that gets `request` and the parsed `route` and
returns `true`, `false`, `{ allowed, status, message }`, or your own
`Response`. Typical code reads your session (cookie, JWT, or Cloudflare Access)
and checks whether that user may reach `route.namespace` and `route.repo`.

The map refuses (403) any route or method it doesn't list, and it has a key
for every `route.resource`, the SDK's own `refs`, `paths` and `from-template`
too. So a route that a later SDK version adds is a type error in your map
until you give it a rule, or `false` to keep it off. A resource is `false`
(all of it refused) or an object with a rule for each method it takes, so
`repo: { GET: opens, DELETE: writes }` can't let a reader delete. A `HEAD`
request uses the `GET` rule and answers without a body. A key the SDK doesn't
know, or a function in place of the map, is a `TypeError` at setup. TypeScript
rejects a missing route or method at compile time; in plain JavaScript (or at
run time), a partial map starts fine and answers 403 for any route or method
it omits, so a route added in a later SDK version stays closed until you list
it. `authorize` guards operations, not CORS preflight (`OPTIONS` 204) or
invalid requests (400/404/405).

A check that several routes share, such as a signed-in session, is one
function that each of their rules points to:

```ts
import type { AuthorizeResult, AuthorizeRules } from '@cloudflare/artifacts/server';

const signedIn = async (request: Request): Promise<AuthorizeResult> =>
  (await sessionUser(request)) ? true : { allowed: false, status: 401, message: 'Sign in to view repositories' };

// Any signed-in user may read every repo; nobody may write through this proxy.
const readers: AuthorizeRules = {
  namespaces: false, namespace: false, tokens: false, fork: false, import: false, 'from-template': false,
  repos: { GET: signedIn, POST: false },
  repo: { GET: signedIn, DELETE: false },
  log: { GET: signedIn }, refs: { GET: signedIn }, paths: { GET: signedIn }, commit: { GET: signedIn },
  tree: { GET: signedIn }, blob: { GET: signedIn }, file: { GET: signedIn }, raw: { GET: signedIn },
};
```

A check on the whole request, whatever the route (a tenant header, a rate
limit, middleware that already signs the user in), belongs in your Worker
before it calls the handler: answer there, and keep the map for what differs
by route.

`authorize` is required on `createArtifactsHandler` and runs before every request; without it
there, `createArtifactsHandler` throws a `TypeError` when it is called. It gets the parsed
route (`namespace`, `repo`, `resource`, `isMutation`, on `POST …/tokens`
`tokenScope` and `tokenTtlSeconds`, on file reads, `raw` and `file`,
`ref` and `filePath`, and on `paths` the `ref` and the folder as `filePath`) and returns `true`,
`false`, `{ allowed: false, status, message }`, or your own `Response`. A
`status` outside 400–599 is answered as 403.
On `POST …/tokens` and `POST …/repos` the repo name comes from the request
body (the handler answers 400 without a valid one), and on `DELETE …/tokens/:id` from `?repo=` (the SDK always sends it;
the handler answers 400 without it), so a per-repo check also covers minting,
revoking and creating. The handler revokes only a token of that repo, also
with an API token, where REST alone would revoke the id in any repo. A fork
names the new repo `route.targetRepo`.

On a POST, `route.body` is the body Artifacts gets: only the route's
documented fields, each of its JSON type (a field of another type, such as
`read_only: "true"`, is a 400 before `authorize`). A rule gets the route
narrowed to its resource, and so `route.body` narrowed to the route's own
fields (a rule shared across resources checks `route.resource` first), spelt as
Artifacts gets them (`read_only`, `default_branch`, `ttl`), so a misspelt
`route.body?.readOnly` is a type error rather than a check that never fires.
The `request` that `authorize` gets carries the same bytes, so read
`route.body` instead of parsing it. `route` is `authorize`'s own copy:
changing it changes nothing the handler sends.

```ts
import type { ArtifactsRouteResource, AuthorizeResult, AuthorizeRules, ParsedArtifactsRouteOf } from '@cloudflare/artifacts/server';

// Signs the caller in and checks the namespace, then runs `check`.
// `AppUser` is your app's signed-in user.
function forUser<R extends ArtifactsRouteResource>(check: (user: AppUser, route: ParsedArtifactsRouteOf<R> & { namespace: string }) => AuthorizeResult) {
  return async (request: Request, route: ParsedArtifactsRouteOf<R>): Promise<AuthorizeResult> => {
    const user = await sessionUser(request); // your cookie, JWT or Access check
    if (!user) {
      return { allowed: false, status: 401, message: 'Sign in to view repositories' };
    }
    if (!route.namespace || !user.namespaces.includes(route.namespace)) {
      return { allowed: false, status: 403, message: `No access to ${route.namespace}` };
    }
    return check(user, { ...route, namespace: route.namespace });
  };
}

const deny = (message: string): AuthorizeResult => ({ allowed: false, status: 403, message });
const inNamespace = forUser(() => true);
const opens = forUser((user, route) => (route.repo && user.canOpen(route.namespace, route.repo) ? true : deny(`No access to ${route.repo}`)));
// Rights are per repo: a writer on one repo is not a writer on the next.
const writes = forUser((user, route) =>
  route.repo && user.canOpen(route.namespace, route.repo) && user.canWrite(route.namespace, route.repo) ? true : deny('Read-only access'));
// These make a new repo, named by `route.repo` (from the body or the path).
// A writable one also needs write rights; `route.body` is what Artifacts gets.
const creates = forUser<'repos' | 'import' | 'from-template'>((user, route) =>
  route.repo && user.canCreate(route.namespace, route.repo) && (route.body?.read_only === true || user.canWrite(route.namespace, route.repo))
    ? true
    : deny(`Cannot create ${route.repo}`));
// A fork reads `route.repo` and makes `route.targetRepo`.
const forks = forUser<'fork'>((user, route) =>
  route.repo && route.targetRepo && user.canOpen(route.namespace, route.repo) && user.canCreate(route.namespace, route.targetRepo) &&
  (route.body?.read_only === true || user.canWrite(route.namespace, route.targetRepo))
    ? true
    : deny(`Cannot create ${route.targetRepo}`));
// Read-only users may mint read tokens; a write token needs write rights.
const mints = forUser<'tokens'>((user, route) =>
  route.repo && user.canOpen(route.namespace, route.repo) && (route.tokenScope === 'read' || user.canWrite(route.namespace, route.repo))
    ? true
    : deny('Read-only access'));

// One rule per route and method. Anything not listed is refused (403).
const authorize: AuthorizeRules = {
  namespaces: false, // listing and creating namespaces span every tenant
  namespace: { GET: inNamespace, DELETE: false },
  repos: { GET: inNamespace, POST: creates }, // `filterRepos` trims the list (below)
  repo: { GET: opens, DELETE: writes },
  tokens: { GET: opens, POST: mints, DELETE: writes },
  fork: { POST: forks },
  import: { POST: creates }, // still blocked unless you set `allowImport`
  'from-template': { POST: creates }, // still needs `allowTemplateUrl`
  log: { GET: opens },
  refs: { GET: opens },
  paths: { GET: opens },
  commit: { GET: opens },
  tree: { GET: opens },
  blob: { GET: opens },
  file: { GET: opens },
  raw: { GET: opens },
};
```

After a rule allows a request, `filterRepos` still runs on it, as below: a
repo it hides answers 404 on every read, on delete, as a fork's source, and on
its token routes.

The repo list (`GET …/repos`) has no `route.repo`, so the check above lets a
user who may open one repo list every repo name. Trim the list with
`filterRepos`. It gets the same parsed `route` as `authorize`, so
`route.namespace` is the namespace being listed:

```ts
createArtifactsHandler({
  /* … */
  filterRepos: async (request, repos, route) => {
    const user = await sessionUser(request);
    return repos.filter((repo) => user?.canOpen(route.namespace, repo.name));
  },
});
```

`filterRepos` also hides repos from requests by name: a hidden repo answers
404, the same as a missing one. Each read of a repo (its info, refs, history,
files, commits, trees, blobs), deleting it, a fork of it, and its token routes
(mint, list, revoke) run `filterRepos` on that one repo, whose info the handler
reads once and keeps for 30 s per binding (deletes check fresh info). A name
clash still answers 409: creating a repo (create, import, template), or forking
into one, under a hidden repo's name.

A filtered page can hold fewer repos than `limit`. Page on `hasMore` and
`cursor`, not on the page's length: they still follow the full list. A page
the filter empties is followed to the next one, up to 5 pages per request.
Counts that would include repos the caller may not see are left out: the
list's `totalCount`, and each namespace's `repo_count`; a page's `count` is
what the caller sees. A `search` runs in the handler on the trimmed list, not
in Artifacts, so a search for a hidden repo's name finds nothing and says
nothing about it. Like any repo search, it reads the whole namespace, at most
5,000 repos (413 past that); the cap counts every repo there, hidden ones
too. `filterNamespaces` trims the namespace list's counts the same way.

To list repos across namespaces (`listReposAcross`), the browser makes one
repo-list request per namespace, so `authorize` and `filterRepos` run for
each one; a namespace the user may not open comes back in `errors`, and the
rest still list. For `listReposAcross('all')` the browser also reads the
namespace list, which is closed by default. Allow `GET` in
`authorize.namespaces` (checking the session directly — this account-wide
route has no `route.namespace`, so don't reuse `inNamespace`) and trim the
list to the user's namespaces with `filterNamespaces` (neither opens creating
namespaces):

```ts
createArtifactsHandler({
  /* … */
  authorize: {
    ...authorize,
    namespaces: {
      GET: async (request) =>
        (await sessionUser(request))
          ? true
          : { allowed: false, status: 401, message: 'Sign in to list namespaces' },
      POST: false,
    },
  },
  filterNamespaces: async (request, namespaces) => {
    const user = await sessionUser(request);
    return namespaces.filter((ns) => user?.namespaces.includes(ns.namespace));
  },
});
```

The hooks fail closed. If `authorize` or an `allowImport` check throws or
rejects, the request gets a 403; only `true` or `{ allowed: true }` lets it
through. If `filterRepos` or `filterNamespaces` throws, rejects or returns
something other than an array, or the upstream list can't be read, the
request gets an error and no list: a 502, or a 500 when the API returned
a body that isn't JSON. The response body doesn't include the error; the
handler logs a failed hook with `console.error`.

What the handler already does for you:

- Allows only the Artifacts REST routes, plus the SDK's `_sdk` routes for
  refs (`_sdk/refs`, the browser-facing route that returns the combined
  branches, tags and default branch list), file paths and templates. Anything
  else is a 400.
- Answers a repo's whole file list in one request. `listFilePaths`
  (`repo.filePaths`, `useFilePaths`, the loaders' `paths`) on a proxy client
  asks the SDK route `GET …/repos/:repo/_sdk/paths`, and the handler lists
  the tree itself after `authorize` and `filterRepos` (a hidden repo is a
  404): it pages Artifacts' tree listing, 1,000 entries a read, and where
  that listing is missing (the local simulator, an older deploy) it walks
  one folder a read, 16 at a time. It stops with a 413 past 64 folder levels,
  5,000 reads or 200,000 entries (or the caller's lower `FileTreeOptions`), or when the
  Worker runs out of subrequests (paid Workers allow 10,000 per request by
  default), never with part of the list. Past its own caps the 413 says to
  list a smaller folder, since a higher limit changes nothing. A bad ref, a
  path that is a file or a missing folder gets the SDK's own 400 or 404 with
  its message. It keeps each
  tree's list in memory by tree hash, which never changes, up to about 20 MB
  of paths per handler (per binding for `handleArtifacts`), so the next viewer
  of that tree gets it without reading Artifacts. `HEAD` and `refs/heads/…`
  or `refs/tags/…` are read fresh on every request (one refs read), so a
  push shows at once. With an API token every read is a REST request
  against the account's rate limit.
  A browser whose handler has no such route (it answers 400) walks the tree
  itself, one request per folder, from then on.
- Refuses cross-site writes before `authorize`, so a cookie session cannot
  be used from another site: a POST must send `Content-Type: application/json`
  (415 otherwise), and a POST or DELETE whose `Origin` or `Sec-Fetch-Site`
  says another site gets a 403, unless the origin is `corsOrigin`. Server
  callers, which send neither header, pass.
- Reads a request body once, at most 64 KiB of it (`maxBodyBytes`) before
  `authorize`, and answers 413 past that. It forwards only the route's
  documented fields, and answers 400 (`10100`) for a field of the wrong JSON
  type, or a number too large to be finite (`1e400`). It forwards only the
  query parameters the SDK client sends for the route, and drops the rest:
  `limit` and `cursor` on lists (plus `search`, `sort` and `direction` on the
  repo list), `ref`, `limit` and `offset` on `log`, `ref` and `path` on
  `file`, `ref`, `path`, `tree`, `maxDepth`, `maxEntries` and `maxTreeReads`
  on `_sdk/paths`, `state`, `page` and `per_page` on a repo's token list, and
  `repo` on a revoke. A POST takes none. `maxBodyBytes` and
  `maxTokenTtlSeconds` must be whole numbers: `Number(env.X)` with the
  variable unset is `NaN`, and the handler throws a `TypeError` at setup
  rather than run without the cap.
- Removes the 24-hour git write `token` that create, fork and import return,
  unless you set `returnRepoTokens: true`. Mint a short, scoped one through
  `POST …/tokens` instead. An answer it cannot read gets a 502, since it may
  hold the token.
- Rejects path traversal with the same check every SDK transport runs,
  including encoded dots (`%2e%2e`, `%252e%252e`) in the path and in query
  values such as a file's `?path=`. It sends a file's `?path=` without empty
  pieces or a leading `/` (which Artifacts ignores), the spelling
  `route.filePath` has. A path with an empty segment (`//` or a
  trailing `/`) or a malformed escape gets a 400 too, and `parseArtifactsRoute`
  returns `null` for it. The handler also blocks account-wide routes (list or create namespaces). To list namespaces from a browser, allow `namespaces.GET` in `authorize` and set `filterNamespaces`;
  `allowAccountRoutes` opens every account-wide route, for admin tools.
- Blocks the raw import route, which takes any URL, unless you set
  `allowImport`. For starter repos, allow their hosts with `allowTemplateUrl`
  and use [`createFromTemplate`](templates.md). If admins need raw import,
  pass a host allowlist:

  ```ts
  createArtifactsHandler({
    /* … */
    allowImport: (url) => /^https:\/\/(github\.com|gitlab\.com)\//.test(url),
  });
  ```
- Sends `Cache-Control: private, no-store`, so no cache serves one user's data
  to the next. Set `cacheImmutableObjects: true` to let a browser keep commit,
  tree and blob responses for a year, when one browser profile is one user.
- Answers with `nosniff` and a sandboxing CSP, file bytes and its own errors
  alike, so a repo's HTML or SVG cannot run on your origin.
- Streams file bytes instead of buffering them, with the upstream's
  `Content-Type`, `ETag`, `Last-Modified` and `Content-Disposition` when it
  sends them.
- Answers the same way with a binding, an API token or any transport: JSON in
  the REST envelope `{ result, success, errors, messages }`, where `messages`
  is always empty. An upstream error comes back as that envelope, with the
  upstream's status and `Retry-After`. A successful POST (create, fork,
  import, template, token, namespace) answers 201, as REST does. `DELETE
  /namespaces/:ns` answers 200 with `result: null`, where the REST API sends
  204 with no body.
- Keeps server details out of error answers. Artifacts' own 4xx errors come
  through as Artifacts sent them, such as `10101` for a bad repo name or
  `10201` for a repo that already exists, and so do the refs route's own 413
  (too many refs) and 404 (the repo's git remote has no ref list), and the
  paths route's 413 (past a limit) and 404 (a ref the repo does not have).
  Account quota errors (`10307` daily operations limit on 429 with
  `Retry-After` when upstream sends one, `10308` storage limit on 403, and
  `10309` repo count limit on 403) are the only backend quota/403 messages
  passed through with Artifacts' text and code. Any other error gets a generic
  message with the same status: a 5xx, any other 401 or 403 (Artifacts refused
  the server's API token or binding, not the user), or an error body that is
  not an Artifacts envelope (an HTML error page, a binding's internal message).
  The handler logs the error itself with `console.error`, so look in the
  Worker's logs, not the browser, when you debug one. A template that
  `allowTemplateUrl` refuses is the handler's own 400 or 403 and keeps its
  message.

## 3. Keep Git tokens short, and revoke them when you remove someone

Artifacts checks access only when it issues a token. After that, the token
works for git pull and push until it expires or you revoke it, whatever
`authorize` says later. Someone you remove keeps every token they already
got, and a token can last up to a year.

- The SDK asks for short tokens: `tokens.create({ scope })` lasts 1 hour
  (`ttlSeconds: 3600`). `scope` is required, and more than 30 days needs
  `allowLongTtl: true`.
- The handler caps them with `maxTokenTtlSeconds`, 3600 by default (60 to
  31,536,000). It answers 400 to a `ttl` that is not whole seconds from 60 to
  the cap (a string, a fraction, `null`), and to a missing `scope` (Artifacts
  would give `write`). A missing `ttl` means Artifacts' 24 hours (86,400): a
  400 while the cap is lower, and sent on as `ttl: 86400` once the cap is
  86,400 or more. So `route.tokenTtlSeconds` in `authorize` is always the
  `ttl` Artifacts gets.
  Raise the cap for service tokens:

  ```ts
  createArtifactsHandler({ /* … */ maxTokenTtlSeconds: 86_400 });
  ```
- Keep a record of who got each token, and revoke those tokens when you
  remove the person:

  ```ts
  interface Env {
    TOKENS: KVNamespace; // a KV binding for the record
  }

  // Call this from `fetch` instead of `handlerFor(env)(request)`. A token is
  // minted only for a signed-in user, and recorded for that user before it is
  // returned: one the record cannot hold is revoked, not handed out.
  async function proxyAndRecordTokens(request: Request, env: Env): Promise<Response> {
    // Only `POST …/tokens` mints; the route the mint rule allows says for sure.
    if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/tokens')) {
      return handlerFor(env)(request);
    }
    const user = await sessionUser(request);
    // A one-off handler (a mint reads no refs) whose mint rule keeps the route
    // it allowed: the namespace and the repo from the body.
    let minted: ParsedArtifactsRouteOf<'tokens'> | undefined;
    const response = await createHandler(env, {
      ...authorize,
      tokens: {
        GET: opens,
        DELETE: writes,
        POST: async (request, route) => {
          const verdict = await mints(request, route);
          minted = verdict === true ? route : undefined;
          return verdict;
        },
      },
    })(request);
    if (!response.ok || !user || !minted?.namespace || !minted.repo) {
      return response;
    }
    const { namespace, repo } = minted;
    const { result } = (await response.clone().json()) as { result: { id: string } };
    try {
      await env.TOKENS.put(`${user.id}:${result.id}`, JSON.stringify({ namespace, repo }));
    } catch {
      await artifacts(env).repo(namespace, repo).tokens.revoke(result.id);
      return Response.json({ error: 'Try again' }, { status: 503 });
    }
    return response;
  }

  // When you remove the user (`artifacts(env)` is the module-scope client from section 5).
  // First make `sessionUser` stop returning them, so no new token is minted.
  // Returns the token ids it could not revoke; their records stay, so call it
  // again to retry. KV lists can lag a minute behind writes: call it again
  // after that, too.
  async function revokeTokensOf(env: Env, userId: string): Promise<Array<string>> {
    const client = artifacts(env);
    const failed: Array<string> = [];
    // KV lists at most 1,000 keys a page: follow the cursor to the end.
    let cursor: string | undefined;
    do {
      const page = await env.TOKENS.list({ prefix: `${userId}:`, cursor });
      for (const { name } of page.keys) {
        const record = await env.TOKENS.get(name);
        const id = name.slice(userId.length + 1);
        try {
          // A key with no record yet is not done: keep it for the next call.
          if (!record) {
            throw new Error('no record');
          }
          const { namespace, repo } = JSON.parse(record) as { namespace: string; repo: string };
          await client.repo(namespace, repo).tokens.revoke(id);
          await env.TOKENS.delete(name);
        } catch {
          failed.push(id);
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return failed;
  }
  ```

  Without a record, revoke every active token on the repos the person could
  reach. A revoked token leaves the active list, so read the first page and
  revoke it until it comes back empty; a token minted during the sweep goes
  too:

  ```ts
  async function revokeAllTokens(env: Env, repoName: string) {
    const repo = artifacts(env).repo('acme-agents', repoName);
    for (;;) {
      const { items } = await repo.tokens.list({ perPage: 100 });
      if (items.length === 0) {
        return;
      }
      for (const token of items) {
        await repo.tokens.revoke(token.id);
      }
    }
  }
  ```

  Everyone else then mints a new one.

## 4. Point the browser at it

Serve the app and the proxy from the same origin and you need no CORS. If the
app runs elsewhere, set `corsOrigin` to that one exact origin
(`https://app.example.com`), never `*`. It allows `Authorization` and
`Content-Type`; list any other header the app sends in `corsAllowHeaders`
(`['X-Tenant-Id']`), and set `corsCredentials: true` if it signs in with
cookies across origins.

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';

const client = createArtifactsClient({
  baseUrl: '/api/artifacts',
  headers: async () => ({ Authorization: `Bearer ${await getSessionToken()}` }),
});
```

### Cookies and cross-site requests

If the app signs users in with a cookie, the browser sends it with every
request to the proxy, including requests another site starts. Set your own
session cookie like this:

```http
Set-Cookie: __Host-session=<id>; Path=/; Secure; HttpOnly; SameSite=Lax
```

`SameSite=Lax` keeps the cookie off requests other sites start in the
background; `Strict` also keeps it off links from other sites. `HttpOnly`
keeps it away from page scripts.

Behind Cloudflare Access, the browser carries Access's `CF_Authorization`
cookie for your hostname. Its SameSite and HttpOnly are set per Access
application, and by default it has no SameSite restriction and no HttpOnly
([Access cookies](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/#access-cookies)).
In the application's cookie settings, set SameSite to Lax and turn on HttpOnly,
unless another site needs that cookie. Cloudflare's docs warn that Strict can
cause redirect loops.

SameSite doesn't replace the handler's `Origin` and `Sec-Fetch-Site` checks:

- With no restriction (the Access default), any site can send a write with
  the cookie attached.
- `Lax` and `Strict` don't separate sibling subdomains: `evil.example.com` is
  the same site as `app.example.com`, so its requests carry the cookie. Only
  the `Origin` check refuses them.
- `Lax` still sends the cookie when another site links to a proxy URL. These
  are GET requests, which only read; file bytes come with `nosniff` and a
  sandboxing CSP so they cannot run on your origin.

With `corsCredentials` and an app on another site, the cookie needs
`SameSite=None; Secure` to reach the proxy at all, so the `Origin` check is
the only thing that refuses cross-site writes. Keep the app and the proxy on
one site when you can.

The client never follows a redirect, so its headers cannot reach another
host. A redirect (often a sign-in page after a session ends) fails with an
error that says so; mount the proxy at the exact `baseUrl`. The handler
does the same with its API token: a redirect from the Cloudflare API answers
500, and the browser never sees the `Location`.

The SDK's repository runs this exact path (proxy transport → handler with
`authorize` → mock data) under Playwright, including 401 and 403 messages in
the UI: see its [`scenarios`](https://github.com/cloudflare/artifacts-sdk/tree/main/scenarios) folder.

## 5. Cache across requests

Server code that reads Artifacts itself (rendering a page, a cron job) should
keep one client at module scope, keyed by the binding it was built from, so it
never reads through a binding the current `env` no longer has:

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';
import type { ArtifactsClient } from '@cloudflare/artifacts';
import { createBindingTransport } from '@cloudflare/artifacts/server';
import type { ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';

const clients = new WeakMap<ArtifactsWorkerBinding, ArtifactsClient>();
function artifacts(env: Env): ArtifactsClient {
  let client = clients.get(env.ARTIFACTS);
  if (!client) {
    client = createArtifactsClient({ transport: createBindingTransport({ namespaces: { 'acme-agents': env.ARTIFACTS } }) });
    clients.set(env.ARTIFACTS, client);
  }
  return client;
}
```

With an API token, use `createCloudflareTransport({ accountId, apiToken })`,
and key the client by account and token (`${env.CF_ACCOUNT_ID}:${env.CF_ARTIFACTS_TOKEN}`,
a `Map` of one entry), so a rotated token or another account gets a new client. Both transports come from
`@cloudflare/artifacts/server`, never the root entry, so browser code
cannot import them and browser bundles leave them out.

- Commits, trees and blobs never change, so the client keeps them in LRU caches:
  500 commits (8 MiB of messages), 1,000 trees (200,000 entries), 1,000 blobs
  and at most 32 MiB of blob bytes (`engine: { commitCacheSize, commitCacheBytes,
  treeCacheSize, treeCacheEntries, blobCacheSize, blobCacheBytes }`). It also
  keeps each tree's file path list (about 20 MB of paths), so `listFilePaths`
  for a tree it has listed reads nothing.
- A client created per request starts empty every time and throws that away.
- Cache keys are `namespace/repo:hash`, so one client can serve many tenants
  safely. The cache does not check access: run your own check for the current
  caller before every read, as `authorize` does for the proxy. Build one
  client per upstream identity (binding, or account and API token), and call
  `clearObjectCache()` when a repo is deleted some other way than this
  client's `deleteRepo` and its name may come back.
- Names, refs, file paths and token ids can come from your users. Every
  client call and transport answers 400, without sending anything, when one has
  a `.` or `..` segment (also percent-encoded), a backslash or a control
  character, so a path like `../../other-ns/repos/x` cannot leave the repo.

## What's next

- [Build a diff view](diff-view.md)
- [Use the Effect client](effect-client.md)
- [Artifacts API behaviour](../artifacts-api.md): rate limits, errors, binding vs REST
