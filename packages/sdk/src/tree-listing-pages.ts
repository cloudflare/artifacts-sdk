import { Effect } from 'effect';
import type { ArtifactsError } from './errors.js';
import { HASH_RE as FULL_HASH_RE } from './routes.js';
import { sortTreeEntries } from './diff.js';
import { createArtifactsError } from './errors.js';
import type { ListTreeFiles, TreeListingResult } from './tree-listing.js';
import type { TreeEntryType } from './types.js';

/** Entries per page of binding `readTree(opts)` and REST `GET …/tree`: the most Artifacts allows. */
export const TREE_LISTING_PAGE_SIZE = 1000;
/** The deepest `maxDepth` Artifacts takes. */
const TREE_LISTING_MAX_DEPTH = 64;
const ENTRY_TYPES = new Set<TreeEntryType>(['tree', 'blob', 'exec', 'symlink', 'gitlink']);

function invalidListing() {
  return Effect.fail(createArtifactsError('Artifacts answered the tree listing in a shape the SDK does not know', 502));
}
/** Git's empty tree: Artifacts lists it without children, and without counting it as cut off. */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * One page of Artifacts' recursive tree listing: binding `readTree(opts)`, or
 * REST `GET …/tree` with `result_info.cursor` as `cursor`. Entry paths are
 * relative to the listed folder. `truncated` is true on every page with a
 * cursor; on the last page it means a folder was deeper than `maxDepth`.
 */
export interface TreeListingPage {
  /** Checked: a page without them fails with 502. */
  truncated?: boolean;
  incomplete?: boolean;
  entries?: ReadonlyArray<{ path: string; type: TreeEntryType; hash: string }>;
  cursor?: string;
}

/**
 * One page of the listing of `path` at commit `ref`, or `null` when Artifacts
 * has no listing to page (a deploy or simulator without it, or a rollout
 * between versions). Other errors fail the read, a missing tree with 404.
 */
export type ListTreePage = (
  namespace: string,
  repo: string,
  page: { ref: string; path: string; maxDepth: number; cursor?: string },
  signal?: AbortSignal
) => Promise<TreeListingPage | null>;

/** `Array.isArray` would widen the list to `any[]`. */
function isEntryList(entries: TreeListingPage['entries']): entries is NonNullable<TreeListingPage['entries']> {
  return Array.isArray(entries);
}

/**
 * Every file path under a folder, from its listing paged to the end, in the
 * order the folder walk gives (folders first, then by name, depth first) and
 * with what it needed in the walk's terms, so the walk's limits and cache
 * apply unchanged. Past `maxEntries` or `maxReads` pages, or deeper than
 * `maxDepth` folder levels, it stops with `paths: null`. `null` when the
 * listing is missing, or cannot tell what the walk would: a subtree Artifacts
 * skipped, or a folder past the 64 levels it lists.
 */
function listFilePathsByPages(
  listPage: (cursor: string | undefined, maxDepth: number) => Effect.Effect<TreeListingPage | null, ArtifactsError>,
  limits: { maxDepth: number; maxEntries: number; maxReads: number }
): Effect.Effect<TreeListingResult, ArtifactsError> {
  return Effect.gen(function* () {
    // The walk lists a folder `maxDepth` levels down; Artifacts counts levels by path segments.
    const depth = Math.min(limits.maxDepth + 1, TREE_LISTING_MAX_DEPTH);
    const folders = new Map<string, Array<{ name: string; type: TreeEntryType }>>();
    const expanded: Array<string> = [];
    const pathsSeen = new Set<string>();
    const directories = new Set<string>(['']);
    const cursors = new Set<string>();
    let entries = 0;
    let folderLevels = 0;
    let cursor: string | undefined;
    for (let pages = 0; ; pages++) {
      if (pages >= limits.maxReads) {
        return { list: { paths: null, entries, treeReads: pages + 1, folderLevels } };
      }
      yield* Effect.annotateCurrentSpan('artifacts.tree.pages', pages + 1);
      const page = yield* listPage(cursor, depth);
      if (page === null) {
        return { list: null, treeReads: pages };
      }
      if (!isEntryList(page.entries) || typeof page.truncated !== 'boolean' ||
        (page.cursor !== undefined && typeof page.cursor !== 'string') ||
        (page.incomplete !== undefined && typeof page.incomplete !== 'boolean')) {
        return yield* invalidListing();
      }
      // A backfill can omit subtrees. Never cache an incomplete listing.
      if (page.incomplete) {return { list: null, treeReads: pages + 1 };}
      for (const entry of page.entries) {
        entries += 1;
        if (entries > limits.maxEntries) {
          return { list: { paths: null, entries, treeReads: pages + 1, folderLevels } };
        }
        if (typeof entry?.path !== 'string' || typeof entry.hash !== 'string' || !FULL_HASH_RE.test(entry.hash) ||
          !ENTRY_TYPES.has(entry.type) || pathsSeen.has(entry.path) ||
          entry.path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
          return yield* invalidListing();
        }
        pathsSeen.add(entry.path);
        const slash = entry.path.lastIndexOf('/');
        const dir = slash === -1 ? '' : entry.path.slice(0, slash);
        let list = folders.get(dir);
        if (!list) {
          list = [];
          folders.set(dir, list);
        }
        list.push({ name: entry.path.slice(slash + 1), type: entry.type });
        if (entry.type === 'tree') {
          directories.add(entry.path);
          const levels = entry.path.split('/').length;
          folderLevels = Math.max(folderLevels, levels);
          if (levels < depth && entry.hash !== EMPTY_TREE_HASH) {
            expanded.push(entry.path);
          }
        }
      }
      if (page.cursor) {
        if (cursors.has(page.cursor)) {return yield* invalidListing();}
        cursors.add(page.cursor);
        cursor = page.cursor;
        continue;
      }
      if (page.truncated) {
        return depth > limits.maxDepth
          ? { list: { paths: null, entries, treeReads: pages + 1, folderLevels: depth } }
          : { list: null, treeReads: pages + 1 };
      }
      if (expanded.some((path) => !folders.has(path))) {
        return { list: null, treeReads: pages + 1 };
      }
      // An orphan would be silently dropped when flattening from the root.
      for (const dir of folders.keys()) {
        if (!directories.has(dir)) {return yield* invalidListing();}
      }
      const paths: Array<string> = [];
      const visit = (dir: string) => {
        for (const entry of sortTreeEntries(folders.get(dir) ?? [])) {
          const path = dir ? `${dir}/${entry.name}` : entry.name;
          if (entry.type === 'tree') {
            visit(path);
          } else if (entry.type !== 'gitlink') {
            paths.push(path);
          }
        }
      };
      visit('');
      return { list: { paths, entries, treeReads: pages + 1, folderLevels } };
    }
  });
}

/**
 * The binding or REST transport's `ListTreeFiles`: `listPage` paged to the
 * end. Only those transports import this, so a proxy client's bundle leaves
 * the pager out.
 */
export function pagedTreeListing(listPage: ListTreePage): ListTreeFiles {
  return (namespace, repo, { ref, path, ...limits }, read) =>
    listFilePathsByPages((cursor, maxDepth) => read((pageSignal) => listPage(namespace, repo, { ref, path, maxDepth, cursor }, pageSignal)), limits);
}
