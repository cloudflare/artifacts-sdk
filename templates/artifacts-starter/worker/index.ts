/**
 * Serves `/api/artifacts/*` read-only from the Artifacts binding, so no token
 * reaches the browser; the built app is served as static assets. Cloudflare
 * Access decides who signs in, and `authorize` checks the Access JWT on every
 * request.
 */
import { handleArtifacts } from '@cloudflare/artifacts/server';
import type { ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';
import { NAMESPACE } from '../src/namespace';
import { requireAccess } from './access';
import type { AccessEnv } from './access';

interface Env extends AccessEnv {
  ARTIFACTS: ArtifactsWorkerBinding;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    // `vite` (`npm run dev:binding`) has no Access in front, and reads the local simulator, not your account.
    const access = (req: Request) => (import.meta.env.DEV && import.meta.env.MODE === 'development' ? true : requireAccess(req, env));
    return handleArtifacts(request, {
      bindings: { [NAMESPACE]: env.ARTIFACTS },
      basePath: '/api/artifacts',
      // One GET rule per resource it reads. Anything not listed is refused, so
      // a route a later SDK adds stays off until it gets a rule here.
      authorize: {
        namespace: { GET: access },
        repos: { GET: access },
        repo: { GET: access },
        log: { GET: access },
        refs: { GET: access },
        paths: { GET: access },
        commit: { GET: access },
        tree: { GET: access },
        blob: { GET: access },
        file: { GET: access },
        raw: { GET: access },
      },
    });
  },
};
