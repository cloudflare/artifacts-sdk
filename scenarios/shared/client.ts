import { createArtifactsClient } from '@cloudflare/artifacts';
import type { ArtifactsClient } from '@cloudflare/artifacts';

/** A browser client that talks to the scenario backend as `user`, the way a host app would. */
export function createScenarioClient(
  user: string | null,
  extraHeaders: Record<string, string> = {}
): ArtifactsClient {
  return createArtifactsClient({
    baseUrl: '/api/artifacts',
    headers: () => ({
      // The scenario server's demo identity (`SCENARIO_USER_HEADER`), not a credential.
      ...(user ? { 'X-Demo-User': user } : {}),
      ...extraHeaders,
    }),
  });
}
