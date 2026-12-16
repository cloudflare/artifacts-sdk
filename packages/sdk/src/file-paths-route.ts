import { createArtifactsError, overBudgetMessage, overBudgetOf } from './errors.js';
import type { ArtifactsError } from './errors.js';
import { FILE_TREE_KEYS } from './options.js';
import type { TransportRequest } from './transport.js';
import type { FileTreeOptions, TreeTarget } from './types.js';

/**
 * The SDK's file list route: `GET /namespaces/:ns/repos/:repo/_sdk/paths`
 * with `?ref=&path=` or `?tree=`, and the caller's `FileTreeOptions`. The
 * proxy lists the tree next to Artifacts and answers every file path in one
 * response, so a browser makes one request instead of one per folder.
 */
export const SDK_PATHS_RESOURCE = 'paths';

/**
 * The most the route reads, whatever the caller asks for. Each upstream read
 * (a page of 1,000 entries of Artifacts' tree listing, or one folder where
 * the walk runs) is a subrequest of one Worker request, and Workers allow
 * 10,000 per request on the paid plan by default, so 5,000 reads leave room
 * to spare. 200,000 entries keep the list, its JSON and the per-tree cache's
 * copy (20 MiB of paths) well inside a Worker's 128 MB. Past any cap the
 * route answers 413, never a partial list.
 */
export const FILE_PATHS_ROUTE_LIMITS = { maxDepth: 64, maxTreeReads: 5000, maxEntries: 200_000 } as const satisfies Required<FileTreeOptions>;

/**
 * A walk's 413 message past one of the route's caps, which no caller limit
 * raises, with advice that helps instead; `null` for any other error.
 */
export function routeCapMessage(error: ArtifactsError, limits: Required<FileTreeOptions>): string | null {
  const budget = overBudgetOf(error);
  const key = FILE_TREE_KEYS.find((name) => name === budget?.option);
  return budget && key && limits[key] >= FILE_PATHS_ROUTE_LIMITS[key]
    ? overBudgetMessage(budget, "that is this server's most, so list a smaller folder")
    : null;
}

/** The route's query for `listFilePaths(ns, repo, target, limits)`. */
export function filePathsQuery(target: TreeTarget, limits: FileTreeOptions): NonNullable<TransportRequest['query']> {
  const query: NonNullable<TransportRequest['query']> = typeof target === 'string' ? { tree: target } : { ref: target.ref, path: target.path };
  for (const key of FILE_TREE_KEYS) {
    query[key] = limits[key];
  }
  return query;
}

function invalid(message: string): ArtifactsError {
  return createArtifactsError(message, 400, [{ code: 10_100, message }]);
}

/** What the route was asked for, each limit no higher than `FILE_PATHS_ROUTE_LIMITS`, or the 400 that says why not. */
export function readFilePathsQuery(
  query: TransportRequest['query']
): { target: TreeTarget; limits: Required<FileTreeOptions> } | ArtifactsError {
  const text = (key: string) => (query?.[key] === undefined ? undefined : String(query[key]));
  const tree = text('tree');
  const ref = text('ref');
  const path = text('path');
  if (tree !== undefined && (ref !== undefined || path !== undefined)) {
    return invalid('Pass ?tree=<tree hash>, or ?ref= with an optional ?path=, not both');
  }
  const limits: Required<FileTreeOptions> = { ...FILE_PATHS_ROUTE_LIMITS };
  for (const key of FILE_TREE_KEYS) {
    const given = text(key);
    if (given === undefined) {
      continue;
    }
    const value = Number(given);
    if (!/^\d+$/.test(given) || !Number.isSafeInteger(value)) {
      return invalid(`\`${key}\` must be a whole number of at least 0, not ${JSON.stringify(given)}`);
    }
    limits[key] = Math.min(value, FILE_PATHS_ROUTE_LIMITS[key]);
  }
  const target = tree ?? { ...(ref !== undefined && { ref }), ...(path !== undefined && { path }) };
  return { target, limits };
}
