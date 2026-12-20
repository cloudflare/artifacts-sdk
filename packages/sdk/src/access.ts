import { createArtifactsError } from './errors.js';
import { parseArtifactsRequest } from './routes.js';
import type { ParsedArtifactsRequest } from './routes.js';
import type { ArtifactsTransport, TransportRequest } from './transport.js';
import { treeListingOf, withTreeListing } from './tree-listing.js';

type Access = 'reader' | 'writer' | 'tokens';

/** A token list is a GET too. Check the parsed route before any upstream work. */
export function checkAccess(access: Access, route: ParsedArtifactsRequest): void {
  if (route.resource === 'tokens') {
    if (access === 'tokens') {return;}
  } else if (access === 'reader' && route.method === 'GET') {
    return;
  } else if (access === 'writer') {
    // Template imports check for an existing repo and resolve the default branch.
    if (route.method !== 'GET' || route.resource === 'repo' || route.resource === 'refs') {return;}
  }
  throw createArtifactsError(`The Artifacts ${access} cannot perform ${route.method} on ${route.resource}`, 403);
}

/** Restrict local dispatch as well as the methods given to a consumer.
 * A proxy or custom transport controls its own internal credentials. */
export function restrictTransport(upstream: ArtifactsTransport, access: Access): ArtifactsTransport {
  const transport: ArtifactsTransport = {
    direct: upstream.direct,
    getRawUrl: access === 'reader' ? upstream.getRawUrl?.bind(upstream) : undefined,
    async request<T>(request: TransportRequest) {
      const route = parseArtifactsRequest(request);
      if (!('resource' in route)) {throw route;}
      checkAccess(access, route);
      const canonical = { ...request, path: route.path };
      return upstream.request<T>(route.resource === 'refs' ? { ...canonical, nativeRefsOnly: true } : canonical);
    },
  };
  const listing = access === 'reader' && treeListingOf(upstream);
  return listing ? withTreeListing(transport, listing) : transport;
}
