import { createArtifactsError } from './errors.js';
import type { TransportResponse } from './transport.js';

/** Like REST: `limit` 1–200 (cursor mode). */
export const LIST_MAX_LIMIT = 200;
/** Page-by-page repo scans (search, binding sort, filtered proxy search) stop past this many repos. */
export const LIST_SCAN_MAX_REPOS = 5000;

/** Trims and lowercases a repo search query; whitespace-only means no search. */
export function normalizeSearchTerm(search: string | undefined): string | undefined {
  const trimmed = search?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

/** Case-insensitive substring match against a repo's name or description. */
export function matchesRepoSearch(repo: { name: string; description: string | null }, term: string): boolean {
  return repo.name.toLowerCase().includes(term) || (repo.description !== null && repo.description.toLowerCase().includes(term));
}

/** Slices a complete list of matched repos into one cursor-paged transport response with exact `total_count` and `has_more`. */
export function pageRepoMatches<T>(
  matches: ReadonlyArray<T>,
  limit: number | undefined,
  cursor: string | undefined
): TransportResponse<Array<T>> {
  if (limit === undefined) {
    // Like REST without `limit`: the first 50.
    const items = matches.slice(0, 50);
    return {
      data: items,
      resultInfo: { count: items.length, total_count: matches.length, has_more: items.length < matches.length },
    };
  }
  // The cursor is an offset into the matches; like REST, an invalid one starts over.
  const start = Number(cursor ?? 0);
  const offset = Number.isInteger(start) && start > 0 ? start : 0;
  const items = matches.slice(offset, offset + limit);
  const hasMore = offset + limit < matches.length;
  const next = hasMore ? String(offset + limit) : undefined;
  return {
    data: items,
    resultInfo: { cursor: next, count: items.length, total_count: matches.length, has_more: hasMore },
  };
}

/** Reads every page of a repo list up to `maxRepos` (413 past the cap), stopping on empty pages or repeating cursors. */
export async function scanRepoPages<T>(
  readPage: (cursor: string | undefined) => Promise<{ items: ReadonlyArray<T>; cursor?: string; hasMore?: boolean }>,
  options: { signal?: AbortSignal; maxRepos?: number; overCapMessage: string }
): Promise<Array<T>> {
  const maxRepos = options.maxRepos ?? LIST_SCAN_MAX_REPOS;
  const all: Array<T> = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    options.signal?.throwIfAborted();
    const page = await readPage(cursor);
    all.push(...page.items);
    if (all.length > maxRepos) {
      throw createArtifactsError(options.overCapMessage, 413, [{ code: 10_402, message: options.overCapMessage }]);
    }
    cursor = page.items.length > 0 && page.hasMore !== false ? page.cursor : undefined;
    if (cursor !== undefined && seen.has(cursor)) {
      break;
    }
    if (cursor !== undefined) {
      seen.add(cursor);
    }
  } while (cursor);
  return all;
}
