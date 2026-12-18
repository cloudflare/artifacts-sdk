# Start from a template

Let users create a repo from a starter repo: they pick one and a name, and get
a new Artifacts repo with that code.

**Your app owns its template list.** The SDK keeps no lists. It gives you a
type for a template, one rule to check it, and `createFromTemplate` to import
it.

## Before you begin

- The [proxy from a Worker](proxy-worker.md) set up.
- Starter repos reachable over public `https://` git. Check each licence lets
  your users copy it.

Templates use **import**, not fork: fork only copies a repo inside one
namespace, and starter repos usually live elsewhere (GitHub, another
namespace).

## 1. Keep your list in app code, typed

```ts
import type { ArtifactsTemplate } from '@cloudflare/artifacts';

// `ArtifactsTemplate` is { url: string; branch?: string; depth?: number }.
// Add whatever your picker shows.
interface StarterTemplate extends ArtifactsTemplate {
  id: string;
  name: string;
}

// Sample: replace with your own repos.
const STARTERS: ReadonlyArray<StarterTemplate> = [
  { id: 'my-starter', name: 'My starter', url: 'https://github.com/acme/starter', depth: 1 },
];
```

The list can live anywhere you like: code, config, a database, per tenant.

## 2. Allow the hosts on the server

The proxy refuses every template URL until you opt in with a host list:

```ts
import { createArtifactsHandler } from '@cloudflare/artifacts/server';

const handler = createArtifactsHandler({
  namespaces: { 'acme-agents': env.ARTIFACTS },
  basePath: '/api/artifacts',
  allowTemplateUrl: { hosts: ['github.com'] },
  authorize, // your check from the proxy guide
});
```

This adds one SDK-only route, `POST /namespaces/:ns/repos/:repo/_sdk/from-template`
with `{ url, branch?, depth? }`. `authorize` sees it as a mutation on
`:ns`/`:repo`; in a rule map it is the `'from-template'` key's `POST` rule. The server then checks the URL with `parseArtifactsTemplate`:

- `https:` only, no credentials, no port, otherwise **400**;
- a host from `hosts` (exact match, no wildcards), otherwise **403**;
- `branch` a non-empty string and `depth` a whole number of at least 1.

Without `allowTemplateUrl`, the route answers 403. If only some users may
create from templates, check that in `authorize`; if only your own list is
allowed, check `url` against it there too.

The raw import route (`POST …/repos/:repo/import`) stays **blocked** either
way: turn it on with `allowImport` for admin tools only.

## 3. Check input in the app with the same rule

`parseArtifactsTemplate(input, { hosts? })` returns the template or throws an
`ArtifactsError` whose message fits a form. Use it to validate a pasted URL
before you send it, so the app and the server agree:

```ts
import { parseArtifactsTemplate } from '@cloudflare/artifacts';

function urlError(url: string): string | null {
  try {
    parseArtifactsTemplate({ url }, { hosts: ['github.com'] });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid URL';
  }
}
```

## 4. Create the repo

```tsx
import { useState } from 'react';
import { useCreateFromTemplate } from '@cloudflare/artifacts/react';

function NewRepo({ onCreated }: { onCreated: (repo: string, branch: string | null) => void }) {
  const create = useCreateFromTemplate({ namespace: 'acme-agents' });
  const [starter, setStarter] = useState<StarterTemplate>();
  const [name, setName] = useState('');

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (!starter) return;
        try {
          const result = await create.mutate({ repo: name, template: starter });
          if (result.outcome === 'confirmed') onCreated(result.repo.name, result.defaultBranch);
        } catch {
          // `create.failure` and `create.error` below say what went wrong.
        }
      }}
    >
      {STARTERS.map((t) => (
        <label key={t.id}>
          <input type="radio" name="template" onChange={() => setStarter(t)} />
          {t.name}
        </label>
      ))}
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="repo-name" />
      <button disabled={!starter || !name || create.isPending}>
        {create.phase === 'importing' ? 'Copying the template…' : 'Create repo'}
      </button>
      {create.data && create.data.outcome !== 'confirmed' && <p>Check the existing repository before continuing.</p>}
      {create.failure === 'name_taken' && <p>That name is taken.</p>}
      {create.failure === 'still_importing' && <p>Still importing. Open the repo in a minute.</p>}
      {create.failure === 'too_large' && <p>This repo is over 40 MB: set depth: 1.</p>}
      {create.error && <p>{create.error.message}</p>}
    </form>
  );
}
```

- `phase` is `idle`, `importing`, `done` or `error`. Artifacts reports no
  percentage, so show elapsed time from `startedAt` for a progress line.
- `failure` names what went wrong: `url` (400), `name_invalid` (400 10101),
  `forbidden` (403: host not allowed, or `authorize` said no), `name_taken`
  (409), `still_importing` (409 10302: an import into that name is already
  running), `remote_unreachable` (422: private or missing remote), `too_large`
  (413: over 40 MB without `depth`), `other`.
- Repo names must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`. Check that before
  enabling the button.

## 5. Open the new repo on its real branch

Check `result.outcome` before acting on the new repo. Only `'confirmed'`
means the server received the import acknowledgement and verified the
resulting repository identity. A lost reply can leave a matching repo with
`'unconfirmed'` ownership on a direct client. A competing import can have
the same source. The proxy returns 409 in this case and withholds the
repository. Inspect it through a separately authorized read.
An older proxy can omit this field. In either case, verify the repo before
writing to it. The returned `template` describes the request.

Use `defaultBranch` from Git HEAD. Stored `repo.default_branch` can differ.
`refsStatus` distinguishes `'available'`, `'empty'` and `'unavailable'`.
Retry a failed ref read separately. Never repeat an import to retrieve refs.

## Without a proxy

Server code (a Worker, a job) imports directly when its client allows the
hosts:

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';
import { createBindingTransport } from '@cloudflare/artifacts/server';

const client = createArtifactsClient({
  transport: createBindingTransport({ namespaces: { 'acme-agents': env.ARTIFACTS } }),
  engine: { allowTemplateUrl: { hosts: ['github.com'] } },
});
await client.createFromTemplate('acme-agents', 'new-site', { url: 'https://github.com/acme/starter', depth: 1 });
```

Without `engine.allowTemplateUrl`, `createFromTemplate` sends the template to the
proxy route. A binding, API-token or mock client has no proxy, so there it fails at
once with a 400 that names `engine: { allowTemplateUrl: { hosts } }`.

## How long it takes

The import request blocks until the copy is done. While it runs, every other
route on that repo answers `409` with code `10302` and `Retry-After: 5`; every
SDK read waits that out for up to `engine.importWaitMs` (120 s), asking again
at most once a second and at most 60 times. If the import request itself
times out (502, 504 or a dropped connection), the SDK reads the repo
without replaying the write. It rejects a name already taken before the
import or contradictory evidence afterwards (source, write policy or an
observed branch after a timeout) with 409. The SDK cannot prove import
depth or who created a matching repo from these observations.

In our 2026-12-08
measurements, small public repos imported in about 3 to 4 s, and a 24 MB
monorepo with `depth: 1` in about 4 s. Remotes over 40 MB need `depth`.

With `depth: 1` the new repo has one commit whose parents are not stored, so
its history starts there. Leave `depth` out to keep the source's history.

## What's next

- [Proxy from a Worker](proxy-worker.md)
- [Artifacts API behaviour: Import](../artifacts-api.md)
