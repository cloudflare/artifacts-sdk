# Cloudflare Artifacts API: how to call it

How the service answers, measured against production on 2026-12-08 and the
local simulator (`@cloudflare/vite-plugin` 2.0 rc, workerd 1.20261203.1).
Docs: <https://developers.cloudflare.com/artifacts/llms.txt>. Types:
`@cloudflare/workers-types` 5.20261203.1 `experimental/index.d.ts`.

Everything below was confirmed by a request unless marked _docs only_.
The SDK follows these rules for you; they matter when you call the API directly.

## Three surfaces

| Surface | Auth | Shape |
|---|---|---|
| REST `https://api.cloudflare.com/client/v4/accounts/:account/artifacts` | Cloudflare API token (Artifacts Read / Edit) | snake_case, v4 envelope |
| Workers binding `env.ARTIFACTS` | none; bound to **one** namespace | camelCase RPC objects, throws `.code` errors |
| Git smart HTTP `https://:account.artifacts.cloudflare.net/git/:ns/:repo.git` | repo token (`Bearer <full token>` or Basic with the part before `?expires=`) | git v1/v2 upload-pack, v1 receive-pack |

The SDK types the REST request bodies (`CreateRepoWire`, `ForkRepoWire`,
`ImportRepoWire`, `CreateTokenWire`), a commit as sent (`ArtifactCommitWire`,
epoch-second times) and the envelope (`CloudflareEnvelope`). They come from
`@cloudflare/artifacts/server`, for a custom transport or gateway; the
root entry has only the camelCase types app code uses.

None of them sends CORS headers: REST answers `OPTIONS` with 405, git with
401 and no `Access-Control-*`. A browser must go through a backend.

## Refs

| Ref form | REST `log`/`file`/`raw`, binding `log`/`readFile` (prod) | Local simulator |
|---|---|---|
| omitted (`log` only) | the repo's git `HEAD` | same |
| `main`, `feature/x` (short branch) | resolves | resolves |
| `v0.1` (tag, annotated or light) | resolves, peeled to the commit | resolves |
| 40-hex commit hash | resolves | resolves |
| `HEAD` | not supported: `log` → `[]`, `file`/`raw` → 404 | resolves |
| `refs/heads/main`, `refs/tags/v0.1` | not supported | resolves |
| 7-char short hash | does not resolve | does not resolve |
| unknown name | `log` → `200 []` (not 404); `file` → 404 | same |

- Pass short branch or tag names, or full commit hashes. Never rely on
  `ref=HEAD`; omit `ref` on `log` to get the default branch, or resolve the
  default branch with `refs()`.
- The SDK does this for every `ref` and commit hash it takes: it resolves
  `refs/heads/…`, `refs/tags/…` and `HEAD` (for file/raw reads) to their
  advertised tip hash (a short name could hit a same-named tag, or look like a
  hash), lowercases a full hash, sends `log` no ref for `HEAD`, passes a short
  branch or tag name as it is, and never expands a commit prefix from
  local history. A name like `deadbeef` can be a branch or tag. Use all 40
  hex characters to select a commit.
- **Don't use `default_branch` as a ref.** After an import it can name a
  branch other than the remote's `HEAD`. Use `refs().defaultBranch`, or
  resolve the head commit with `log?limit=1` (no ref) and use its hash.
- A ref containing `/` in the `raw` route must be `%2F`-encoded:
  `/raw/feature%2Fx/README.md` works, `/raw/feature/x/README.md` is 404.
  The file path after the ref may use literal slashes.
- Branches and tags are listed by REST `GET …/repos/:repo/refs` (API token
  only; a repo token is `401`) and binding `listRefs({ prefix?, limit?,
  cursor? })`. Both answer `{ head: { target, hash }, refs: [{ name,
  shortName, kind, hash, peeledHash? }], cursor? }`, in snake case on REST,
  where the cursor is in `result_info.cursor`. `limit` is 1–100 (default
  100), REST refuses unknown query keys with `400`, and the cursor must be
  followed even after a short page. An annotated tag's `peeledHash` is the
  commit it points at; a tag on a tree has none. Neither costs a counted
  operation.
- The SDK's `repo.refs()` pages through that list on the server (binding or
  API token), with no token. Browsers get the result through the SDK-only
  route `GET …/repos/:repo/_sdk/refs`. Where the list is missing, it reads
  git `info/refs` (`git ls-remote --symref`) instead: a 60 s read token,
  then `<remote>/info/refs?service=git-upload-pack`, reusing one token per
  repo until 20 s before it expires (each token lives at most 60 s). It
  decides on every call. The list is missing on the local simulator (its
  repo has no `listRefs`), on a deploy without it (binding `TypeError` "The
  RPC receiver does not implement the method", REST plain-text `404 Not
  Found`), and during a rollout between versions (`UPSTREAM_UNAVAILABLE`,
  REST `503`). A missing repo is a `404` envelope and fails as usual.

## Objects

Hash params (`commit`, `tree`, `blob`, binding `read*`) must be 40 lowercase
hex characters. Anything else, including upper case or short hashes, is
`400 10100 "Invalid SHA-1 hash"` (binding: `INVALID_INPUT`).

| Route | OK | Wrong type | Missing |
|---|---|---|---|
| `GET …/commit/:hash` / `readCommit` | commit JSON, `Cache-Control: public, max-age=31536000, immutable` | tree hash → 404 `Commit not found` (binding: `null`) | 404 / `null` |
| `GET …/tree/:hash` / `readTree` | immediate children, immutable cache | **commit hash is accepted** (returns its root tree); blob → `422 10100` (binding: `INVALID_INPUT`) | 404 `Tree not found` / `null` |
| `GET …/blob/:hash` / `readBlob` | bytes, `application/octet-stream`, immutable cache; binding `Blob` with `type: ""` | tree/commit → 404 / `null` | 404 `Blob not found` / `null` |

`tree/:hash` lists one folder. A whole tree comes from REST
`GET …/repos/:repo/tree?ref&path&recursive=true&limit&max_depth&cursor` (API
token only; a repo token is `401`) or binding `readTree({ ref, path,
recursive: true, limit, maxDepth, cursor })`:

- It answers `{ treeHash, path, truncated, entries: [{ name, mode, hash,
  type, path, size? }], cursor? }`, in snake case on REST, where the cursor
  is in `result_info.cursor`. `limit` is 1–1000, `maxDepth` 1–64.
- Entries come depth first in git order, with paths relative to `path`.
- `truncated` is true on every page with a cursor. On the last page it means
  a folder was deeper than `maxDepth` levels.
- `ref` takes a short branch or tag name or a commit hash; a full ref name
  (`refs/heads/main`) or a tree hash is not found. A missing ref, a missing
  folder and a file path are all `null` (REST `404 10200 "Tree not found"`).
- `incomplete` marks a page that left out blob sizes or skipped a subtree
  Artifacts could not read.
- It is a read: never counted on the free plan.

The SDK's `listFilePaths` on a binding or API token pages that listing,
1,000 entries a read, at the commit hash a ref resolves to, and puts the
paths in the same order as a folder walk (folders first, then by name). It
walks one folder a read instead for a tree hash, and where the listing is
missing or incomplete. It accepts the legacy `readTreeAtPath` alias and
the native options overload. It falls back on a deploy without either
(binding `TypeError` "The
RPC receiver does not implement the method", REST plain-text `404 Not
Found`), during a rollout between versions (`UPSTREAM_UNAVAILABLE`, REST
`503`), when a folder has no listed entries (a skipped subtree), or when
folders go 64 levels deep (as deep as the listing reaches). Any other error fails the call. The proxy handlers do the same
next to Artifacts and answer the browser in one response, through the
SDK-only route `GET …/repos/:repo/_sdk/paths`.

Before a commit or log page enters the cache, the SDK checks 40-character
hex hashes, parents, identities, messages and timestamps. A single commit
read must answer with the requested hash. Malformed data fails with an
`ArtifactsError` of status 0. No entry from a malformed page is cached.

Commit JSON (REST and binding are identical):

```json
{ "hash": "…40", "treeHash": "…40", "message": "Subject\n\nBody",
  "author": { "name": "…", "email": "…" }, "committer": { … },
  "parents": ["…"], "authoredAt": 1767204000, "committedAt": 1767225600 }
```

- Timestamps are Unix **seconds**. The timezone offset is dropped (an author
  date of `+05:00` comes back as plain UTC seconds).
- Merge commits list every parent. `log` follows the **first parent only**.

Tree entry: `{ name, mode, hash, type }`, in git byte order (not
directories first). Modes are as git stores them, so directories are
`"40000"` (no leading zero). Types:
`blob` 100644, `exec` 100755, `symlink` 120000, `tree` 40000,
`gitlink` 160000. There is no size field (the whole-tree listing has
`size?` on blobs).

## Files

| | `GET …/file?ref&path` | `GET …/raw/:ref/:path` | binding `readFile({ref,path})` |
|---|---|---|---|
| Body | bytes | bytes | `Blob` |
| Content type | always `application/octet-stream` | sniffed: `text/plain; charset=utf-8` for any text (HTML, JSON, CSS, TS too), `image/png`, else `application/octet-stream` | same sniffing as `raw` (`text/plain;charset=utf-8`) |
| Security headers | none | `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff` | n/a |
| `HEAD` method | yes, with `Content-Length` | yes, with `Content-Length` | n/a |
| Cache | `no-store` | `no-store` | n/a |
| Directory path | 404 | 404 | `null` |
| Symlink | returns the link target text, not the target file | same | same |
| Gitlink path | 404 | 404 | `null` |
| Empty file | 200, 0 bytes | 200 | `Blob` size 0 |
| Leading `/` or `./` | ignored | — | ignored |
| `..` in path | 404 (`file`) | | |
| Missing `ref`/`path` | `400 10100`, `source.pointer` names the field | 404 text/plain | `INVALID_INPUT` |

Binary bytes round-trip exactly (2.5 MB random file checked by SHA-1).
There is no `ETag`.

## Log

- `limit` default 50, values above 1000 are silently capped to 1000;
  `limit=0` or negative → `400 10100 "Too small"` on REST, but the
  binding returns `[]` for `limit: 0` (simulator: `INVALID_INPUT`).
- `offset` beyond the end → `[]`; negative → 400.
- No `result_info`; there is no "has more" flag. Fewer than `limit` items
  means the end.

## Repos

Repo JSON (REST): `id, name, description, default_branch, created_at,
updated_at, last_push_at, source, read_only, remote`. List items add
`status` (`ready` | `importing` | `forking`). The SDK types `status`, a
token's `state` and a namespace's `jurisdiction` as open unions
(`'ready' | … | (string & {})`): a value Artifacts adds later still type-checks,
so give your `switch` a `default` instead of assuming the list is complete. Binding `info()` is the same
in camelCase; binding `list()` items add `status` and `jurisdiction` (not in
the published types).

- To detect pushes, poll the head commit (`log?limit=1`) or subscribe to
  events. Don't poll `last_push_at` or `updated_at`; in our tests neither
  changed after a push.
- `source`: `null` for created repos, `git:<url>.git` for imports,
  `artifacts:<ns>/<repo>` for forks.
- Names must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/` (`10101`); a single
  character is fine.

### Create `POST …/repos` → `201`

Body `{ name, description?, default_branch?, read_only? }`. Result
`{ id, name, description, default_branch, remote, token }`. Duplicate →
`409 10201 "repo already exists: x"`.

### List `GET …/repos`

Two pagination modes, chosen by whether `limit` is sent:

- **No `limit`**: offset mode, `result_info: { page, per_page: 50,
  total_pages, count, total_count }`. `page`/`per_page` query params are
  ignored.
- **With `limit`** (max 200, more → 400): cursor mode, `result_info:
  { cursor, per_page, count }`. A cursor is returned whenever the page is
  full, even if it is the last page; the next request then returns
  `result: []` with an offset-style `result_info`. An invalid cursor is
  ignored and returns the first page. When the page is not full there is
  no cursor (offset-style `result_info`).
- `search`: case-insensitive substring of the name. `sort`
  (`created_at|updated_at|last_push_at|name`, bad value → 400),
  `direction` (`asc|desc`; REST defaults to `desc` for every sort, and the SDK
  sends `direction=asc` when `sort: 'name'` has no `direction` so name lists
  read A→Z).
- Repos that are still importing are left out of the list.
- An unknown namespace returns `200 []`, not 404.

Binding `list({limit?, cursor?})` → `{ repos, total, cursor? }` where
`total` is the namespace-wide count. No search or sort. The SDK's binding
transport searches and sorts by reading pages itself, up to 5,000 repos (413
past that), and takes `limit` 1–200 like REST.

### Get, delete

- `GET …/repos/:name` → repo; missing → `404 10200 "Repository not found"`
  (also for an unknown namespace).
- `DELETE …/repos/:name` → **`202`** `{ id }`. Deleting again also returns
  `202` with the same id. The name stays taken for about a minute
  (`POST` → 409) before it can be reused.
- Binding `delete(name)` → `true`, or `false` when missing.

### Fork `POST …/repos/:name/fork` → `201`

Body `{ name, description?, read_only?, default_branch_only? }`. Result adds
`objects` (REST only; the binding result has no `objects`). Synchronous for
small repos. The fork does not inherit the description. No cross-namespace
fork. Artifacts currently copies every branch and tag; `default_branch_only`
has no effect yet.

Upstream also offers `POST …/repos/:name/shallow-fork` (REST only, taking a
full commit hash) to copy a single commit; the SDK does not wrap it yet.

### Import `POST …/repos/:name/import` → `201`

Body `{ url, branch?, depth?, read_only? }` — the field is **`url`**, it must
be `https://` (`400 "Must be an HTTPS URL"`). The request blocks until the
import finishes. While it runs, every route on that repo returns
`409 10302` with `Retry-After: 5` and `messages: [{ code: 20100, … }]`.
Failures: private or missing remote → `422 10106`; more than 40 MB without
`depth` → `413 10402`; afterwards the repo does not exist. Existing name →
409.

During an import of `cloudflare/worker-template`, `GET …/repos/:name`
answered `409 10302` "currently being imported" with message `20100` "Retry
after 5 seconds"; the import took about 4 s. The remote's `HEAD` is `master`,
so read the default branch from `refs()` rather than `default_branch`. With
`depth: 1` the only commit lists its parents, but they are not in the repo.

## Tokens

- `POST …/tokens` `{ repo, scope?, ttl? }` → `201 { id, token, scope,
  expires_at }` (the secret may arrive as `token`, deprecated `plaintext`,
  or both; the SDK reads `token ?? plaintext` and exposes it as
  `plaintext`). Defaults: scope `write`, ttl 86400. `ttl` must be an
  integer 60–31,536,000 (fractions rejected) → `400 10103`. A bad `scope`
  is rejected with `400`. Unknown repo → 404.
- `plaintext` looks like `art_v2_x_<40 hex>?expires=<unix>`. The docs say
  not to rely on the prefix.
- `GET …/repos/:name/tokens?state=&page=&per_page=` → newest first,
  `state` default `active`, `per_page` max 100, offset `result_info`.
- `DELETE …/tokens/:id` (namespace level, any repo) → `200 { id }`;
  revoking twice is still 200; unknown → 404. Unknown query params are
  ignored. The SDK's REST transport first looks the id up in the repo's
  tokens (`?repo=`), so a repo-scoped check cannot revoke another repo's
  token: the active tokens first (up to 5,000), then the newest 500 of any
  state, where an already expired or revoked one succeeds without a request.
  Anything else is a 404.
- Binding: `repo.createToken(scope?, ttl?)`, `repo.listTokens()` returns
  only active tokens in production (`{ tokens, total }`, no paging), and
  `repo.revokeToken(idOrPlaintext)` works **only for that repo's tokens**;
  another repo's handle returns `false`.
- Tokens are repo-scoped on git too: another repo answers 403
  `Invalid or expired token`.

## Namespaces

- `GET /namespaces` uses the same two pagination modes as repos (default
  `per_page` 100). Items: `{ namespace, jurisdiction, repo_count,
  created_at, updated_at }`, jurisdiction `unrestricted|eu|us|fedramp`.
- `POST /namespaces` `{ namespace, jurisdiction? }` → 201. Physical names
  have 2–63 characters starting with a letter or digit. Later characters
  may also be dots, underscores or hyphens. Local binding aliases can be a
  single character. Only the proxy default binding uses `_default`.
- `DELETE` empty → `204`, no body; non-empty → `409 10202 "Namespace is not
  empty"`. A namespace emptied by repo
  deletes could be deleted about 20 seconds later.
- The binding has no namespace methods; it is fixed to one namespace.

## Errors

REST envelope `{ result: null, success: false, errors: [{ code, message,
documentation_url, source?: { pointer } }], messages }`. Unknown routes
answer a plain-text `404 Not Found`, not an envelope. Unknown methods
(`PUT`, `PATCH`) answer `401 10000 "Authentication error"`.

| code | name | HTTP |
|---|---|---|
| 10100 | INVALID_INPUT | 400 (422 for a wrong object type) |
| 10101 | INVALID_REPO_NAME | 400 |
| 10103 | INVALID_TTL | 400 |
| 10106 | REMOTE_AUTH_REQUIRED | 422 |
| 10200 | NOT_FOUND | 404 |
| 10201 | ALREADY_EXISTS | 409 |
| 10202 | namespace not empty | 409 |
| 10302 / 10303 | IMPORT / FORK_IN_PROGRESS | 409 + `Retry-After` |
| 10307 | OPS_LIMIT_EXCEEDED | 429 + `Retry-After` (until UTC midnight on REST; unset on binding) |
| 10308 | STORAGE_LIMIT_EXCEEDED | 403 |
| 10309 | REPO_COUNT_LIMIT_EXCEEDED | 403 |
| 10400 | INTERNAL_ERROR | 500 |
| 10402 | MEMORY_LIMIT | 413 |
| 10403 | RATE_LIMITED | 429 + `Retry-After: 60` (account killswitch on REST/git; unset on binding) |

On git `info/refs`, an account over its daily operation limit receives HTTP
`200` with a pkt-line `ERR <message>` after the service header instead of
ref lines. The SDK turns that into a `429` error with a fixed message.

Through the proxy (`createArtifactsHandler` and `handleArtifacts`), codes
`10307` (429 daily limit, keeping `Retry-After` when upstream sends one),
`10308` (403 storage limit) and `10309` (403 repo count limit) are the only
backend quota/403 messages passed through with Artifacts' text and code;
every other 401, 403, 5xx or non-envelope backend error stays hidden behind a
generic message and is logged on the server.

Binding errors carry `.code` (string) and `.numericCode`. Through a remote
binding in local dev the error's `name` is plain `"Error"`; the simulator
uses `"ArtifactsError"`. Match on `.code`, never on `name` or
`instanceof`. The SDK turns every binding error into its own `ArtifactsError`
class, with an HTTP `status` and the numeric code, so code that goes through
the SDK never sees the binding's errors.

## Binding shape

`env.ARTIFACTS` is an RPC stub, not a `Fetcher`: calling `.fetch()` fails
with `Handler does not export a fetch() function.` On a remote stub every
property looks like a function, so `typeof binding.fetch` proves nothing.

```ts
interface Artifacts {
  create(name, opts?: { readOnly?, description?, setDefaultBranch? }): Promise<CreateRepoResult>;
  get(name): Promise<ArtifactsRepo>;            // throws NOT_FOUND
  list(opts?: { limit?, cursor? }): Promise<{ repos, total, cursor? }>;
  import({ source: { url, branch?, depth? }, target: { name, opts?: { description?, readOnly? } } });
  delete(name): Promise<boolean>;
}
interface ArtifactsRepo extends Disposable {
  info(); createToken(scope?, ttl?); listTokens(); revokeToken(tokenOrId);
  readCommit(hash); readTree(hash); readBlob(hash); readFile({ ref, path });
  log({ ref?, limit?, offset? }); fork(name, opts?: { description?, readOnly?, defaultBranchOnly? });
  listRefs({ prefix?, limit?, cursor? }): Promise<{ head, refs, cursor? }>;
}
```

## Simulator vs production

The local simulator differs from production: it resolves
`HEAD` and `refs/heads/*`, sets `lastPushAt`, rejects a commit hash in
`readTree` (`INTERNAL_ERROR`), returns `INTERNAL_ERROR` for `readCommit` of
a tree hash, rejects `log({limit: 0})`, returns `false` when revoking an
already revoked token, and has no `listRefs`. Test ref handling against production.

## Limits (_docs only_)

| Limit | Free | Paid |
|---|---|---|
| Counted operations | 1,000 / UTC day | unlimited (billed) |
| Account storage | 100 MB | unlimited (billed) |
| Repository size | 32 MB | 1 GB (repos made from 2026-09-29) |
| Repositories per account | 1,000 | unlimited |
| Control-plane requests | 2,000 / 10 s per namespace | 2,000 / 10 s per namespace |
| Push size / objects | 64 MiB / 50,000 objects | 64 MiB / 50,000 objects |
| File size | 32 MiB | 32 MiB |
| Entries per folder | 100,000 | 100,000 |
