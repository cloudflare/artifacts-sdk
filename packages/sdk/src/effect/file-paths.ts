import { Effect, Semaphore } from 'effect';
import { ArtifactsError, overBudget } from '../errors.js';
import { UNKNOWN_PROXY_ROUTE } from '../routes.js';
import type { ListTreeFiles } from '../tree-listing.js';
import type { ArtifactTreeEntry, ArtifactTreeNode, FileTreeOptions, TreeTarget } from '../types.js';
import type { FilePathList, ObjectCache, ObjectCacheWriter } from './object-cache.js';

const DEFAULT_TREE_MAX_DEPTH = 64;
const DEFAULT_TREE_MAX_ENTRIES = 50_000;
const DEFAULT_TREE_MAX_TREE_READS = 1000;

/** Flattens a walked file tree into file paths (blobs, executables, symlinks; skips folders and submodules). */
function collectFilePaths(nodes: ReadonlyArray<ArtifactTreeNode>): Array<string> {
  const out: Array<string> = [];
  const visit = (list: ReadonlyArray<ArtifactTreeNode>) => {
    for (const node of list) {
      if (node.type === 'tree') {
        if (node.children) {
          visit(node.children);
        }
      } else if (node.type !== 'gitlink') {
        out.push(node.path);
      }
    }
  };
  visit(nodes);
  return out;
}

type Read<A> = Effect.Effect<A, ArtifactsError>;

interface TreeReaderOptions {
  objects: ObjectCache;
  concurrency: number;
  getTreeByHash: (namespace: string, repo: string, hash: string) => Read<ReadonlyArray<ArtifactTreeEntry>>;
  resolveTreeTarget: (
    namespace: string, repo: string, target: TreeTarget, call: string,
    readTree: (hash: string) => Read<ReadonlyArray<ArtifactTreeEntry>>
  ) => Read<{ treeHash: string; prefix: string; commit?: string }>;
  listTreeFiles?: ListTreeFiles;
  readPage: Parameters<ListTreeFiles>[3];
  proxy?: (namespace: string, repo: string, target: TreeTarget, opts?: FileTreeOptions) => Read<{ data: unknown }>;
}

/** One client owns the proxy capability. Every execution gets a fresh
 * traversal and a single budget for descent, pages and fallback. */
export function makeTreeReader({
  objects, concurrency, getTreeByHash, resolveTreeTarget, listTreeFiles, readPage, proxy,
}: TreeReaderOptions) {
  /**
   * One walk's state: the folder reads it made (each distinct tree once, behind
   * one gate of `concurrency`) and what it has needed so far. Made per run, so
   * the same Effect can run again.
   */
  const startWalk = (namespace: string, repo: string, opts: FileTreeOptions | undefined, failOnMaxDepth: boolean) => {
    const maxDepth = opts?.maxDepth ?? DEFAULT_TREE_MAX_DEPTH;
    const maxEntries = opts?.maxEntries ?? DEFAULT_TREE_MAX_ENTRIES;
    const maxTreeReads = opts?.maxTreeReads ?? DEFAULT_TREE_MAX_TREE_READS;
    // Shared subtrees repeat in the result, so count nodes, not requests.
    let entries = 0;
    let folderLevels = 0;
    let overReads = false;
    let priorReads = 0;
    const gate = Semaphore.makeUnsafe(concurrency);
    // Counts the descent to `path` too.
    const reads = new Map<string, Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError>>();
    const readTree = (hash: string): Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError> =>
      Effect.suspend(() => {
        const known = reads.get(hash);
        if (known) {
          return known;
        }
        if (priorReads + reads.size >= maxTreeReads) {
          overReads = true;
          return Effect.fail(overBudget({ what: 'This file tree', amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' }));
        }
        return Effect.cached(gate.withPermits(1)(getTreeByHash(namespace, repo, hash))).pipe(
          Effect.flatMap((read) => {
            reads.set(hash, read);
            return read;
          })
        );
      });

    const walk = (hash: string, dirPrefix: string, depth: number): Effect.Effect<Array<ArtifactTreeNode>, ArtifactsError> =>
      readTree(hash).pipe(
        Effect.flatMap((list) => {
          entries += list.length;
          if (entries > maxEntries) {
            return Effect.fail(overBudget({ what: 'This file tree', amount: `${maxEntries} entries`, option: 'maxEntries' }));
          }
          return Effect.forEach(
            list,
            (entry) => {
              const fullPath = dirPrefix ? `${dirPrefix}/${entry.name}` : entry.name;
              if (entry.type === 'tree') {
                folderLevels = Math.max(folderLevels, depth + 1);
                if (depth < maxDepth) {
                  return walk(entry.hash, fullPath, depth + 1).pipe(
                    Effect.map((children): ArtifactTreeNode => ({ ...entry, path: fullPath, children }))
                  );
                }
                if (failOnMaxDepth) {
                  return Effect.fail(overBudget({ what: 'Listing file paths', amount: `${maxDepth} folder levels`, option: 'maxDepth' }));
                }
              }
              return Effect.succeed<ArtifactTreeNode>({ ...entry, path: fullPath });
            },
            // The gate bounds requests; at most `maxTreeReads` walks wait on it.
            { concurrency: 'unbounded' }
          );
        })
      );

    /**
     * The 413 a fresh walk under these limits would fail with, for a list
     * walked before, after `descent` reads to reach its tree.
     */
    const overLimits = (list: FilePathList, descent: number): ArtifactsError | null => {
      if (descent + list.treeReads > maxTreeReads) {
        return overBudget({ what: 'This file tree', amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' });
      }
      if (list.entries > maxEntries) {
        return overBudget({ what: 'This file tree', amount: `${maxEntries} entries`, option: 'maxEntries' });
      }
      return list.folderLevels > maxDepth ? overBudget({ what: 'Listing file paths', amount: `${maxDepth} folder levels`, option: 'maxDepth' }) : null;
    };

    return {
      readTree,
      walk,
      overLimits,
      treeReads: () => reads.size,
      spend: (count: number) => {
        priorReads += count;
      },
      /** What listing this tree needed (prior listing pages plus walked folders), without the `descent` reads to reach it. */
      needed: (descent: number) => ({ entries, treeReads: (overReads ? maxTreeReads + 1 : priorReads + reads.size) - descent, folderLevels }),
    };
  };

  const getFileTree = (namespace: string, repo: string, target: TreeTarget, opts?: FileTreeOptions) =>
    Effect.suspend(() => {
      const run = startWalk(namespace, repo, opts, false);
      return resolveTreeTarget(namespace, repo, target, 'getFileTree', run.readTree).pipe(
        Effect.flatMap(({ treeHash, prefix }) => run.walk(treeHash, prefix, 0))
      );
    });

  /**
   * `listFilePaths` here: the tree's list from the cache, else paged from
   * Artifacts' tree listing (1,000 entries per read) where the transport has
   * one and the target is a ref, else walked one folder per read. A cached
   * list answers only within the caller's limits, with the 413 a walk would
   * give otherwise. A list past a limit is kept too, so the next call within
   * it fails at once instead of reading thousands of folders again.
   */
  const listFilePathsHere = (namespace: string, repo: string, target: TreeTarget, opts: FileTreeOptions | undefined) =>
    Effect.suspend(() => {
      const run = startWalk(namespace, repo, opts, true);
      return resolveTreeTarget(namespace, repo, target, 'listFilePaths', run.readTree).pipe(
        Effect.flatMap(({ treeHash, prefix, commit }) => {
          const under = (paths: ReadonlyArray<string>) => (prefix ? paths.map((path) => `${prefix}/${path}`) : [...paths]);
          // The cache keeps each tree's own walk; this request's way down to it counts here.
          const descent = run.treeReads();
          const cached = objects.get('paths', namespace, repo, treeHash);
          const over = cached && run.overLimits(cached, descent);
          if (over) {
            return Effect.fail(over);
          }
          if (cached?.paths) {
            return Effect.annotateCurrentSpan('artifacts.paths.source', 'cache').pipe(Effect.as(under(cached.paths)));
          }
          const listed =
            listTreeFiles && commit !== undefined
              ? listTreeFiles(namespace, repo, {
                  ref: commit,
                  path: prefix,
                  maxDepth: opts?.maxDepth ?? DEFAULT_TREE_MAX_DEPTH,
                  maxEntries: opts?.maxEntries ?? DEFAULT_TREE_MAX_ENTRIES,
                  maxReads: (opts?.maxTreeReads ?? DEFAULT_TREE_MAX_TREE_READS) - descent,
                }, readPage)
              : Effect.succeed({ list: null, treeReads: 0 });
          const walkTree = (cache: ObjectCacheWriter) =>
            run.walk(treeHash, '', 0).pipe(
              Effect.map((nodes) => {
                const paths = collectFilePaths(nodes);
                cache.put('paths', namespace, repo, treeHash, { paths, ...run.needed(descent) });
                return under(paths);
              }),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error.status === 413) {
                    cache.put('paths', namespace, repo, treeHash, { paths: null, ...run.needed(descent) });
                  }
                })
              )
            );
          return objects.within((cache) =>
            listed.pipe(
              Effect.flatMap((result) => {
                if (result.list) {
                  cache.put('paths', namespace, repo, treeHash, result.list);
                  const overList = run.overLimits(result.list, descent);
                  if (overList) {
                    return Effect.fail(overList);
                  }
                  if (result.list.paths) {
                    return Effect.annotateCurrentSpan('artifacts.paths.source', 'listing').pipe(Effect.as(under(result.list.paths)));
                  }
                } else {
                  run.spend(result.treeReads);
                }
                return Effect.annotateCurrentSpan('artifacts.paths.source', 'walk').pipe(Effect.andThen(walkTree(cache)));
              })
            )
          );
        })
      );
    });

  /** Set once a proxy answers that it has no paths route (an older handler): this client walks from then on. */
  let pathsRouteMissing = false;

  const listFilePaths = (namespace: string, repo: string, target: TreeTarget, opts?: FileTreeOptions) =>
    Effect.suspend(() => {
      if (!proxy || pathsRouteMissing) {
        return listFilePathsHere(namespace, repo, target, opts);
      }
      return proxy(namespace, repo, target, opts).pipe(
        Effect.flatMap(({ data }) =>
          Array.isArray(data) && data.every((path) => typeof path === 'string')
            ? Effect.succeed<ReadonlyArray<string>>(data)
            : Effect.fail(new ArtifactsError('The Artifacts proxy sent a file list the SDK could not read', { status: 0 }))
        ),
        Effect.catch((error) => {
          // Today's handlers answer 400 for a route they do not know. A 404 can be a
          // server without SDK routes, or a missing repo or ref, so only a walk
          // that succeeds says the route is missing.
          if (error.status === 400 && error.message.startsWith(UNKNOWN_PROXY_ROUTE)) {
            pathsRouteMissing = true;
            return listFilePathsHere(namespace, repo, target, opts);
          }
          if (error.status !== 404) {
            return Effect.fail(error);
          }
          return listFilePathsHere(namespace, repo, target, opts).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                pathsRouteMissing = true;
              })
            )
          );
        })
      );
    });

  return { getFileTree, listFilePaths };
}
