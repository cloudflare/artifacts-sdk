import type { Effect } from 'effect';
import type { ArtifactsError } from './errors.js';
import type { FilePathList } from './effect/object-cache.js';
import type { ArtifactsTransport } from './transport.js';

/**
 * Result of paging Artifacts' tree listing: either a `FilePathList` (complete
 * or stopped by a limit), or `list: null` with the pages already read before
 * falling back to the folder walk.
 */
export type TreeListingResult =
  | { readonly list: FilePathList }
  | { readonly list: null; readonly treeReads: number };

/**
 * Every file path under `path` at commit `ref` from Artifacts' tree listing,
 * in the folder walk's order and terms (`FilePathList`), so the walk's limits
 * and cache apply. `list: null` means walk instead: the listing is missing, or
 * cannot tell what the walk would, carrying how many pages were already read
 * so the walk shares the same read budget. `read` runs each upstream read (the
 * engine retries it as any GET).
 */
export type ListTreeFiles = (
  namespace: string,
  repo: string,
  target: { ref: string; path: string; maxDepth: number; maxEntries: number; maxReads: number },
  read: <A>(attempt: (signal: AbortSignal) => Promise<A>) => Effect.Effect<A, ArtifactsError>
) => Effect.Effect<TreeListingResult, ArtifactsError>;

/** The binding and REST transports' tree listings, which the engine uses for `listFilePaths`. */
const treeListings = new WeakMap<ArtifactsTransport, ListTreeFiles>();

export function withTreeListing<T extends ArtifactsTransport>(transport: T, listTreeFiles: ListTreeFiles): T {
  treeListings.set(transport, listTreeFiles);
  return transport;
}

export function treeListingOf(transport: ArtifactsTransport): ListTreeFiles | undefined {
  return treeListings.get(transport);
}
