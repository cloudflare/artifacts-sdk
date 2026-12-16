import { createArtifactsError } from '@cloudflare/artifacts';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from '@cloudflare/artifacts';
import type { MockRepoFixture } from '@cloudflare/artifacts/mock';
import type { HubTemplate } from './config';

/**
 * Mock mode only: makes template imports behave like production, so every
 * state of the "Use template" dialog can be seen without an account.
 *
 * - After an import returns, the repo answers `409 10302` with `Retry-After`
 *   for a moment, as Artifacts does while it finishes (about 4 s in total).
 * - `?fault=422` or `?fault=413` in the page URL fails every import the way
 *   Artifacts does for an unreadable or too large remote.
 * - `?fault=403` denies the `partner-shared` namespace, as a proxy's
 *   `authorize` would, to show a repository list with one namespace missing.
 */
export function withProductionLikeImports(inner: ArtifactsTransport, fault: string | null): ArtifactsTransport {
  const busyUntil = new Map<string, number>();
  return {
    ...inner,
    async request<T = unknown>(req: TransportRequest): Promise<TransportResponse<T>> {
      const match = /^\/namespaces\/([^/]+)\/repos\/([^/]+)(\/.*)?$/.exec(req.path);
      const repoKey = match ? `${match[1]}/${match[2]}` : undefined;
      if (fault === '403' && req.path.startsWith('/namespaces/partner-shared/')) {
        throw createArtifactsError('No access to partner-shared', 403);
      }
      if (repoKey && match?.[3] === '/import' && req.method === 'POST') {
        if (fault === '422') {
          throw createArtifactsError('Could not read the remote repository', 422, [{ code: 10_400, message: 'remote unreadable' }]);
        }
        if (fault === '413') {
          throw createArtifactsError('Repository is larger than 40 MB', 413, [{ code: 10_413, message: 'too large' }]);
        }
        const res = await inner.request<T>(req);
        busyUntil.set(repoKey, Date.now() + 1500);
        return res;
      }
      if (repoKey && (busyUntil.get(repoKey) ?? 0) > Date.now()) {
        throw createArtifactsError('Repository is being imported', 409, [{ code: 10_302, message: 'importing' }], 2);
      }
      return inner.request<T>(req);
    },
  };
}

/** What a mock import of each template creates: one commit that says it is a stand-in. */
export function mockImportSources(templates: ReadonlyArray<HubTemplate>): Record<string, MockRepoFixture> {
  return Object.fromEntries(
    templates.map((t) => [
      t.url,
      {
        branch: t.branch ?? 'main',
        commits: [
          {
            message: `Import ${t.name}`,
            files: {
              'README.md': `# ${t.name}\n\n${t.description ?? ''}\n\nThis is a mock stand-in for ${t.url}. Switch to a live proxy to import the real repository.\n`,
            },
          },
        ],
      },
    ])
  );
}
