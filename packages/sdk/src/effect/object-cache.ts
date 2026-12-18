import { Clock, Effect, Fiber } from 'effect';
import { canSharePendingIO } from '../runtime.js';
import type { ArtifactsError } from '../errors.js';
import { LruCache } from '../lru.js';
import type { ArtifactCommit, ArtifactRefs, ArtifactTreeEntry } from '../types.js';

/** What a cached commit weighs besides its message: hashes, names, dates. */
const COMMIT_BASE_WEIGHT = 512;
/** Repos whose last ref list a client keeps, to resolve `HEAD` and short hashes. */
const REFS_CACHE_SIZE = 500;
/** Branches and tags across those lists: a few repos with thousands of refs each cannot fill memory. */
const REFS_CACHE_MAX_REFS = 100_000;
/** File path lists a client keeps, one per tree: what makes the next `listFilePaths` of a tree instant. */
const FILE_PATHS_CACHE_SIZE = 1000;
/** Characters across those lists, roughly bytes: about six lists the size of a 40,000-file monorepo. */
const FILE_PATHS_CACHE_CHARS = 20 * 1024 * 1024;

/** Git objects, plus `paths`: a tree's file path list, which never changes under its hash either. */
export type ObjectKind = 'commit' | 'tree' | 'blob' | 'paths';

/**
 * Every file path under a tree, relative to it, with what listing them
 * needed. A list stopped by a limit keeps `paths: null` and at least what it
 * needed, so asking again within that limit fails without reading.
 */
export interface FilePathList {
  readonly paths: ReadonlyArray<string> | null;
  /** Nodes walked, a shared subtree each time it appears (`maxEntries`). */
  readonly entries: number;
  /** Reads below and including this tree (distinct folders walked, or pages of Artifacts' listing), not the reads to reach it (`maxTreeReads`). */
  readonly treeReads: number;
  /** Folder levels below the tree (`maxDepth`). */
  readonly folderLevels: number;
}

export interface ObjectOf {
  commit: ArtifactCommit;
  tree: ReadonlyArray<ArtifactTreeEntry>;
  blob: Uint8Array;
  paths: FilePathList;
}

/** The last ref list read for a repo, and when on the caller clock. */
export interface RefsEntry {
  readonly refs: ArtifactRefs;
  readonly readAt: number;
}

export interface ObjectCacheWriter {
  put<K extends ObjectKind>(kind: K, namespace: string, repo: string, hash: string, value: ObjectOf[K]): void;
}

export interface ObjectCacheOptions {
  commitCacheSize?: number;
  commitCacheBytes?: number;
  treeCacheSize?: number;
  treeCacheEntries?: number;
  blobCacheSize?: number;
  blobCacheBytes?: number;
}

/**
 * The engine's commits, trees, blobs and ref lists, per repo. Objects never
 * change under a hash; ref lists move, so callers trust them only for what
 * cannot go wrong, and for a short window by `readAt`.
 *
 * A read may be answered after the cache was told to forget (a user switch,
 * a deleted repo or namespace). Writes go only through `within`, which drops
 * them once anything was forgotten after the read started, so a late answer
 * never refills the cache for the next user or a new repo under the old name.
 */
export interface ObjectCache {
  get<K extends ObjectKind>(kind: K, namespace: string, repo: string, hash: string): ObjectOf[K] | undefined;
  refs(namespace: string, repo: string): RefsEntry | undefined;
  /**
   * Reads one repo's ref list with `request` and keeps it; a list with no
   * default branch (an empty repo) keeps nothing, as the first push gives it
   * one. Outside Workers, callers share an in-flight read and the
   * request stops once every caller has. A `forget` or `forgetRefs` of the
   * repo drops what the read in flight answers and makes the next call read
   * again.
   */
  readRefs(namespace: string, repo: string, request: Effect.Effect<ArtifactRefs, ArtifactsError>): Effect.Effect<ArtifactRefs, ArtifactsError>;
  /** Drops one repo's ref list (it moved: a push), and the read of it in flight. Objects stay: they never change under a hash. */
  forgetRefs(namespace: string, repo: string): void;
  /** Full hashes of the cached commits of one repo. */
  commitHashes(namespace: string, repo: string): Array<string>;
  /** Puts are dropped once `forget` runs after `use` starts, and once `use` ends. */
  within<A, E, R>(use: (cache: ObjectCacheWriter) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** Drops everything, one namespace's repos, or one repo, and every write already on its way. */
  forget(scope?: { namespace: string; repo?: string }): void;
}

/** A ref list read that callers share. */
interface RefRead {
  readonly fiber: Fiber.Fiber<ArtifactRefs, ArtifactsError>;
  callers: number;
}

/** One list per kind, so a kind's limits never push out another's entries. */
type ObjectLists = { [K in ObjectKind]: LruCache<string, ObjectOf[K]> };

// Names cannot hold `/` or `:`, so these prefixes never reach into another repo.
const repoKey = (namespace: string, repo: string) => `${namespace}/${repo}`;
const objectPrefix = (namespace: string, repo: string) => `${repoKey(namespace, repo)}:`;

export function makeObjectCache(options: ObjectCacheOptions = {}): ObjectCache {
  const objects: ObjectLists = {
    commit: new LruCache(options.commitCacheSize ?? 500, {
      maxWeight: options.commitCacheBytes ?? 8 * 1024 * 1024,
      weigh: (commit) => COMMIT_BASE_WEIGHT + commit.message.length,
    }),
    tree: new LruCache(options.treeCacheSize ?? 1000, {
      maxWeight: options.treeCacheEntries ?? 200_000,
      weigh: (entries) => entries.length,
    }),
    blob: new LruCache(options.blobCacheSize ?? 1000, {
      maxWeight: options.blobCacheBytes ?? 32 * 1024 * 1024,
      weigh: (bytes) => bytes.byteLength,
    }),
    paths: new LruCache(FILE_PATHS_CACHE_SIZE, {
      maxWeight: FILE_PATHS_CACHE_CHARS,
      weigh: (list) => 64 + (list.paths?.reduce((sum, path) => sum + path.length, 0) ?? 0),
    }),
  };
  const refLists = new LruCache<string, RefsEntry>(REFS_CACHE_SIZE, {
    maxWeight: REFS_CACHE_MAX_REFS,
    weigh: ({ refs }) => 1 + refs.branches.length + refs.tags.length,
  });
  // Moved by every `forget`; a write lands only if it has not moved since its read started.
  let generation = 0;
  // The ref read in flight per repo. A read writes its list only while it is still here.
  // Worker requests publish only an identity marker. Their fibers and
  // promises stay private even when a client is held at module scope.
  const refReads = new Map<string, RefRead | symbol>();
  function remember(key: string, owner: RefRead | symbol, refs: ArtifactRefs) {
    return Effect.map(Clock.currentTimeMillis, (readAt) => {
      if (refReads.get(key) !== owner) {return;}
      if (refs.defaultBranch === null) {
        refLists.deleteWhere((k) => k === key);
      } else {
        refLists.set(key, { refs, readAt });
      }
    });
  }
  const forgetRefReads = (match: (key: string) => boolean) => {
    for (const key of [...refReads.keys()].filter(match)) {
      refReads.delete(key);
    }
  };

  return {
    get: (kind, namespace, repo, hash) => objects[kind].get(objectPrefix(namespace, repo) + hash),
    refs: (namespace, repo) => refLists.get(repoKey(namespace, repo)),
    readRefs: (namespace, repo, request) =>
      Effect.flatMap(Effect.context<never>(), (context) =>
        Effect.suspend(() => {
          const key = repoKey(namespace, repo);
          if (!canSharePendingIO()) {
            const owner = Symbol();
            refReads.set(key, owner);
            return request.pipe(
              Effect.tap((refs) => remember(key, owner, refs)),
              Effect.ensuring(Effect.sync(() => {
                if (refReads.get(key) === owner) {refReads.delete(key);}
              }))
            );
          }
          const current = refReads.get(key);
          let read = typeof current === 'symbol' ? undefined : current;
          if (!read) {
            // The request starts after its read is in the map, so its answer can tell whether it is still current.
            const fiber: RefRead['fiber'] = Effect.runForkWith(context)(
              Effect.yieldNow.pipe(
                Effect.andThen(request),
                Effect.tap((refs) => remember(key, started, refs))
              )
            );
            const started: RefRead = { fiber, callers: 0 };
            refReads.set(key, started);
            fiber.addObserver(() => {
              if (refReads.get(key) === started) {
                refReads.delete(key);
              }
            });
            read = started;
          }
          const joined = read;
          joined.callers++;
          return Fiber.join(joined.fiber).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                joined.callers--;
                if (joined.callers === 0) {
                  joined.fiber.interruptUnsafe();
                  if (refReads.get(key) === joined) {
                    refReads.delete(key);
                  }
                }
              })
            )
          );
        })
      ),
    forgetRefs: (namespace, repo) => {
      const key = repoKey(namespace, repo);
      refLists.deleteWhere((k) => k === key);
      forgetRefReads((k) => k === key);
    },
    commitHashes: (namespace, repo) => {
      const prefix = objectPrefix(namespace, repo);
      return objects.commit.keysWhere((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    },
    within: (use) =>
      Effect.suspend(() => {
        const started = generation;
        let open = true;
        const current = () => open && started === generation;
        return use({
          put: (kind, namespace, repo, hash, value) => {
            if (current()) {
              objects[kind].set(objectPrefix(namespace, repo) + hash, value);
            }
          },
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              open = false;
            })
          )
        );
      }),
    forget: (scope) => {
      generation++;
      if (!scope) {
        for (const cache of [...Object.values(objects), refLists]) {
          cache.clear();
        }
        refReads.clear();
        return;
      }
      const { namespace, repo } = scope;
      const objectsOf = repo === undefined ? `${namespace}/` : objectPrefix(namespace, repo);
      for (const cache of Object.values(objects)) {
        cache.deleteWhere((key) => key.startsWith(objectsOf));
      }
      const listOf = (key: string) => (repo === undefined ? key.startsWith(`${namespace}/`) : key === repoKey(namespace, repo));
      refLists.deleteWhere(listOf);
      forgetRefReads(listOf);
    },
  };
}
