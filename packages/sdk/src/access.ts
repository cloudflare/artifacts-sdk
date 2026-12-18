import { createArtifactsError } from './errors.js';
import { parseArtifactsRequest } from './routes.js';
import type { ParsedArtifactsRequest } from './routes.js';
import type { ArtifactsTransport, TransportRequest } from './transport.js';
import { treeListingOf, withTreeListing } from './tree-listing.js';

/** A token list is a GET too. Check the parsed route before any upstream work. */
export function checkReadAccess(route: ParsedArtifactsRequest): void {
  if (route.resource === 'tokens' || route.method !== 'GET') {
    throw createArtifactsError(`The Artifacts reader cannot perform ${route.method} on ${route.resource}`, 403);
  }
}

/** Restrict local dispatch as well as the methods given to a consumer.
 * A proxy or custom transport controls its own internal credentials. */
export function readOnlyTransport(upstream: ArtifactsTransport): ArtifactsTransport {
  const transport: ArtifactsTransport = {
    direct: upstream.direct,
    getRawUrl: upstream.getRawUrl?.bind(upstream),
    async request<T>(request: TransportRequest) {
      const route = parseArtifactsRequest(request);
      if (!('resource' in route)) {throw route;}
      checkReadAccess(route);
      const canonical = { ...request, path: route.path };
      return upstream.request<T>(route.resource === 'refs' ? { ...canonical, nativeRefsOnly: true } : canonical);
    },
  };
  const listing = treeListingOf(upstream);
  return listing ? withTreeListing(transport, listing) : transport;
}
