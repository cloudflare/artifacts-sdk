# Run against the local simulator

Try a real Artifacts binding on your machine, with no account and no API
token. The Cloudflare Vite plugin runs your Worker in workerd with a local
Artifacts simulator behind the binding.

## Before you begin

- Install the plugin and its config package next to Vite:

  ```sh
  npm i -D vite @cloudflare/vite-plugin @cloudflare/config
  ```

  If your package manager blocks install scripts, allow `workerd`'s.
- In `vite.config.ts`, add `cloudflare()` from `@cloudflare/vite-plugin` to
  `plugins`.

## 1. Declare the binding in `cloudflare.config.ts`

The Vite plugin reads `cloudflare.config.ts`, not `wrangler.jsonc`. With
only a `wrangler.jsonc`, `vite` stops with "The Cloudflare Vite plugin no
longer reads Wrangler configuration files".

```ts
import { bindings, defineConfig } from '@cloudflare/config';

export default defineConfig({
  worker: {
    name: 'my-app',
    compatibilityDate: '2026-12-01',
    entrypoint: './worker.ts',
    env: {
      // `remote: false` runs the local simulator instead of your account.
      ARTIFACTS: bindings.artifacts({ namespace: 'acme-agents', dev: { remote: false } }),
    },
  },
});
```

Keep `wrangler.jsonc` if you deploy with Wrangler; both can name the same
binding.

## 2. Use the binding in the Worker

```ts
import { createArtifactsClient } from '@cloudflare/artifacts';
import type { ArtifactsClient } from '@cloudflare/artifacts';
import { createBindingTransport } from '@cloudflare/artifacts/server';
import type { ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';

interface Env {
  ARTIFACTS: ArtifactsWorkerBinding;
}

// One client per binding, outside fetch(), so its commit, tree, blob and ref caches survive requests.
const clients = new WeakMap<ArtifactsWorkerBinding, ArtifactsClient>();
function clientFor(env: Env): ArtifactsClient {
  let client = clients.get(env.ARTIFACTS);
  if (!client) {
    client = createArtifactsClient({
      transport: createBindingTransport({ namespaces: { 'acme-agents': env.ARTIFACTS } }),
    });
    clients.set(env.ARTIFACTS, client);
  }
  return client;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const client = clientFor(env);
    if (new URL(request.url).pathname === '/seed') {
      // A public repo to read: the simulator clones it from GitHub.
      return Response.json(await client.importRepo('acme-agents', 'demo', { url: 'https://github.com/cloudflare/worker-template' }));
    }
    return Response.json(await client.listRepos('acme-agents'));
  },
};
```

## 3. Run it

```sh
npx vite --port 5391
curl localhost:5391/seed   # {"name":"demo","default_branch":"master",…}
curl localhost:5391/       # {"items":[{"name":"demo","status":"ready",…}],…}
```

The simulator keeps its repos in `.cloudflare/` next to the config, so they
survive a restart. Delete that folder to start over.

The simulator is close to production, not the same: it accepts some refs
production rejects and words some errors differently. See the list at the end
of [artifacts-api.md](../artifacts-api.md). Run a last check against a real
namespace before you ship.

## What's next

- [Proxy from a Worker with `authorize`](proxy-worker.md), to serve these
  repos to a browser app
