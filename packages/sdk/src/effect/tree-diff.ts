import { Effect, Semaphore } from 'effect';
import { blobText, buildDiffFile, diffFlatTrees } from '../diff.js';
import type { ArtifactsError } from '../errors.js';
import { overBudget } from '../errors.js';
import { DEFAULT_DIFF_MAX_CHANGED_PATHS, DIFF_LIST_FOUND_PAST_WALK_CAPS } from '../options.js';
import type { InternalDiffOptions } from '../options.js';
import type { ArtifactDiffFile, ArtifactTreeEntry, DiffFileKind, DiffOptions } from '../types.js';

const DEFAULT_DIFF_MAX_FILES = 300;
const DEFAULT_DIFF_MAX_BLOB_BYTES = 512 * 1024;
const DEFAULT_DIFF_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_DIFF_MAX_TREE_READS = 2000;

/** The object reads a diff needs, from the engine (cache and transport) or a test. */
export interface DiffReader {
  tree(hash: string): Effect.Effect<ReadonlyArray<ArtifactTreeEntry>, ArtifactsError>;
  /**
   * Up to `cap + 1` bytes of a blob: `bytes` is `null` past `cap`, and `read`
   * is what was downloaded for it (0 from a cache, or when its length said no).
   */
  blob(hash: string, cap: number): Effect.Effect<{ bytes: Uint8Array | null; read: number }, ArtifactsError>;
  /** Requests in flight across the whole diff: every tree level and every blob. */
  readonly concurrency: number;
}

export interface TreeDiff {
  readonly files: ReadonlyArray<ArtifactDiffFile>;
  readonly truncated: boolean;
  readonly omittedFiles: number;
  readonly stats: { readonly filesChanged: number; readonly additions: number; readonly deletions: number };
}

interface WalkBudget {
  used: number;
  readonly max: number;
  /** Changed files found so far, checked as they are found, before `maxFiles` cuts the list. */
  paths: number;
  readonly maxPaths: number;
  /** Past either cap, stop walking and keep what was found (`stopped`) rather than fail. */
  readonly stopAtCaps: boolean;
  stopped: boolean;
  /** Changed files found past `maxPaths` in folders already read, counted but not kept. */
  overflow: number;
  /** A folder left unread once stopped: how many files were left out is not known. */
  skipped: boolean;
  /** One gate for the whole walk: `concurrency` tree reads in flight, not per level. */
  readonly gate: Semaphore.Semaphore;
}

interface DiffSide {
  kind: DiffFileKind;
  text: string;
  /** Bytes of a side with contents (text or binary): what `maxTotalBytes` counts. */
  shown: number;
  /** Bytes downloaded for a side that turned out `too_large`, then thrown away. */
  wasted: number;
}

const WHAT = 'This diff';

/**
 * Subtree-pruned recursive tree diff: skips walking any directory whose Git
 * tree hash is identical on both sides.
 */
function collectChangedLeaves(
  reader: DiffReader,
  oldTreeHash: string | null,
  newTreeHash: string | null,
  prefix: string,
  oldLeaves: Map<string, ArtifactTreeEntry>,
  newLeaves: Map<string, ArtifactTreeEntry>,
  budget: WalkBudget
): Effect.Effect<void, ArtifactsError> {
  if (oldTreeHash && newTreeHash && oldTreeHash === newTreeHash) {
    return Effect.void;
  }
  const reads = (oldTreeHash ? 1 : 0) + (newTreeHash ? 1 : 0);
  if (budget.stopped || budget.used + reads > budget.max) {
    if (budget.stopAtCaps) {
      budget.stopped = true;
      budget.skipped = true;
      return Effect.void;
    }
    return Effect.fail(overBudget({ what: WHAT, amount: `${budget.max} tree reads`, option: 'maxTreeReads' }));
  }
  budget.used += reads;

  const read = (hash: string | null) =>
    hash ? budget.gate.withPermits(1)(reader.tree(hash)) : Effect.succeed<ReadonlyArray<ArtifactTreeEntry>>([]);
  return Effect.all([read(oldTreeHash), read(newTreeHash)], { concurrency: 2 }).pipe(
    Effect.flatMap(([oldEntries, newEntries]) => {
      const oldByName = new Map(oldEntries.map((e) => [e.name, e]));
      const newByName = new Map(newEntries.map((e) => [e.name, e]));
      const allNames = Array.from(new Set([...oldByName.keys(), ...newByName.keys()]));

      return Effect.forEach(
        allNames,
        (name) => {
          const oldEntry = oldByName.get(name);
          const newEntry = newByName.get(name);
          const fullPath = prefix ? `${prefix}/${name}` : name;

          // A transport may report `blob` for both modes, so a chmod shows only in `mode`.
          if (oldEntry && newEntry && oldEntry.hash === newEntry.hash && oldEntry.type === newEntry.type && oldEntry.mode === newEntry.mode) {
            return Effect.void;
          }

          // A path can be a file on one side and a folder on the other: the file is a leaf, the folder is walked.
          const oldTree = oldEntry?.type === 'tree' ? oldEntry.hash : null;
          const newTree = newEntry?.type === 'tree' ? newEntry.hash : null;
          const oldFile = oldTree ? undefined : oldEntry;
          const newFile = newTree ? undefined : newEntry;
          if (oldFile || newFile) {
            if (budget.paths < budget.maxPaths) {
              budget.paths++;
              if (oldFile) {oldLeaves.set(fullPath, oldFile);}
              if (newFile) {newLeaves.set(fullPath, newFile);}
            } else if (budget.stopAtCaps) {
              budget.stopped = true;
              budget.overflow++;
            } else {
              return Effect.fail(overBudget({ what: WHAT, amount: `${budget.maxPaths} changed files`, option: 'maxChangedPaths' }));
            }
          }
          return oldTree || newTree
            ? collectChangedLeaves(reader, oldTree, newTree, fullPath, oldLeaves, newLeaves, budget)
            : Effect.void;
        },
        // The gate bounds requests; at most `maxTreeReads` walks wait on it.
        { concurrency: 'unbounded' }
      ).pipe(Effect.asVoid);
    })
  );
}

/** A diff side: its text, or why it has none. `wasted` counts at most `cap + 1`, whatever the reader says. */
function readDiffSide(reader: DiffReader, hash: string, cap: number): Effect.Effect<DiffSide, ArtifactsError> {
  return reader.blob(hash, cap).pipe(
    Effect.map(({ bytes, read }): DiffSide => {
      if (!bytes) {
        return { kind: 'too_large', text: '', shown: 0, wasted: Math.min(read, cap + 1) };
      }
      const { text, isBinary } = blobText(bytes);
      return { kind: isBinary ? 'binary' : 'text', text, shown: bytes.byteLength, wasted: 0 };
    })
  );
}

/**
 * The changed files between two trees, within the limits in `options`: the
 * walk stops with a 413 past `maxTreeReads` or `maxChangedPaths`, `maxFiles`
 * cuts the list (`truncated`), and `maxBlobBytes` and `maxTotalBytes` decide
 * which files show contents and which are `too_large`. Each run starts fresh.
 * With `DIFF_LIST_FOUND_PAST_WALK_CAPS`, the walk caps stop the walk instead,
 * and the files found so far come back `truncated`; which folders were read
 * by then depends on the order reads answer in.
 */
export function diffTrees(
  reader: DiffReader,
  oldTreeHash: string | null,
  newTreeHash: string,
  options: DiffOptions & InternalDiffOptions = {}
): Effect.Effect<TreeDiff, ArtifactsError> {
  return Effect.gen(function* () {
    const concurrency = Math.max(1, reader.concurrency);
    const maxFiles = options.maxFiles ?? DEFAULT_DIFF_MAX_FILES;
    const maxBlobBytes = options.maxBlobBytes ?? DEFAULT_DIFF_MAX_BLOB_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_DIFF_MAX_TOTAL_BYTES;
    const budget: WalkBudget = {
      used: 0,
      max: options.maxTreeReads ?? DEFAULT_DIFF_MAX_TREE_READS,
      paths: 0,
      maxPaths: options.maxChangedPaths ?? DEFAULT_DIFF_MAX_CHANGED_PATHS,
      gate: Semaphore.makeUnsafe(concurrency),
      stopAtCaps: options[DIFF_LIST_FOUND_PAST_WALK_CAPS] === true,
      stopped: false,
      overflow: 0,
      skipped: false,
    };
    const oldLeaves = new Map<string, ArtifactTreeEntry>();
    const newLeaves = new Map<string, ArtifactTreeEntry>();
    yield* collectChangedLeaves(reader, oldTreeHash, newTreeHash, '', oldLeaves, newLeaves, budget);

    const entries = diffFlatTrees(oldLeaves, newLeaves);
    const listed = entries.slice(0, maxFiles);
    // Every blob side to read, in path order. A rename or mode change alone
    // reads its one blob once; a submodule has none.
    const sides: Array<string> = [];
    const fileOfSide: Array<number> = [];
    const sideIndex = listed.map((entry, file) => {
      const at = (hash: string | null) => (hash ? (fileOfSide.push(file), sides.push(hash) - 1) : -1);
      if (entry.isGitlink) {
        return null;
      }
      if (entry.oldHash === entry.newHash) {
        const one = at(entry.newHash);
        return { old: one, new: one };
      }
      return { old: at(entry.oldHash), new: at(entry.newHash) };
    });

    // maxTotalBytes counts the files shown. Each side may read
    // min(maxBlobBytes, what is left of it), and a side with contents is
    // charged its size. A side over maxBlobBytes is charged nothing, and
    // neither is the other side of its file, so a few big assets do not make
    // every later small file too_large. What it downloaded before it stopped
    // (only when its length was not known up front) is wasted, and so is its
    // other side, whichever of the two is read first; once that
    // passes maxTotalBytes too, the remaining sides are too_large unread, so
    // a diff never downloads much more than twice the budget. A side cut off
    // by what is left of maxTotalBytes is charged what it downloaded, so the
    // budget is spent and later sides are not read just to be cut off too.
    // Caps depend only on the sides before, never on which request lands
    // first. A batch starts a side early only when its cap is maxBlobBytes
    // whatever the sides before it are charged; on a tight budget the reads
    // go one by one.
    const read: Array<DiffSide> = [];
    let charged = 0;
    let wasted = 0;
    // Files with a too-large side, and what each other file's sides were charged.
    const tooLargeFiles = new Set<number>();
    const chargedByFile = new Map<number, number>();
    // Where each file's sides are in `read`, to drop a side's text once its file shows none.
    const readOfFile = new Map<number, Array<number>>();
    const tooLarge: DiffSide = { kind: 'too_large', text: '', shown: 0, wasted: 0 };
    for (let next = 0; next < sides.length; ) {
      const batch: Array<{ hash: string; cap: number }> = [];
      let worstLeft = maxTotalBytes - charged;
      while (next < sides.length && (batch.length === 0 || (batch.length < concurrency && worstLeft >= maxBlobBytes))) {
        // The other side of a file already too large is not worth reading.
        const skip = wasted > maxTotalBytes || tooLargeFiles.has(fileOfSide[next] ?? -1);
        const cap = skip ? 0 : Math.min(maxBlobBytes, worstLeft);
        batch.push({ hash: sides[next] ?? '', cap });
        worstLeft -= Math.max(cap, 0);
        next++;
      }
      const done = yield* Effect.forEach(batch, ({ hash, cap }) => (cap <= 0 ? Effect.succeed(tooLarge) : readDiffSide(reader, hash, cap)), { concurrency });
      for (const [index, result] of done.entries()) {
        let side = result;
        const file = fileOfSide[read.length] ?? -1;
        const cap = batch[index]?.cap ?? 0;
        if (side.kind === 'too_large' && cap < maxBlobBytes) {
          charged += Math.min(side.wasted, cap);
          tooLargeFiles.add(file);
        } else if (side.kind === 'too_large') {
          // A file with a too-large side shows no contents: what its other side
          // was charged was still downloaded, so it moves from shown to wasted,
          // and that side's text is dropped now rather than held to the end.
          const refund = chargedByFile.get(file) ?? 0;
          wasted += side.wasted + refund;
          charged -= refund;
          chargedByFile.delete(file);
          tooLargeFiles.add(file);
          for (const index of readOfFile.get(file) ?? []) {
            read[index] = tooLarge;
          }
        } else if (tooLargeFiles.has(file)) {
          // Read in the same batch as its file's too-large side.
          wasted += side.shown;
          side = tooLarge;
        } else {
          charged += side.shown;
          chargedByFile.set(file, (chargedByFile.get(file) ?? 0) + side.shown);
        }
        readOfFile.set(file, [...(readOfFile.get(file) ?? []), read.length]);
        read.push(side);
      }
    }

    const none: DiffSide = { kind: 'text', text: '', shown: 0, wasted: 0 };
    const files = listed.map((entry, index) => {
      const where = sideIndex[index];
      if (!where) {
        return buildDiffFile({ entry, oldContents: '', newContents: '', kind: 'binary' });
      }
      const oldSide = read[where.old] ?? none;
      const newSide = read[where.new] ?? none;
      const kind: DiffFileKind =
        oldSide.kind === 'too_large' || newSide.kind === 'too_large'
          ? 'too_large'
          : oldSide.kind === 'binary' || newSide.kind === 'binary'
            ? 'binary'
            : 'text';
      return buildDiffFile({ entry, oldContents: oldSide.text, newContents: newSide.text, kind });
    });
    const omittedFiles = budget.skipped ? 0 : entries.length - listed.length + budget.overflow;
    const stats = files.reduce(
      (acc, file) => ({ filesChanged: acc.filesChanged + 1, additions: acc.additions + file.additions, deletions: acc.deletions + file.deletions }),
      { filesChanged: 0, additions: 0, deletions: 0 }
    );
    return { files, truncated: omittedFiles > 0 || budget.stopped, omittedFiles, stats };
  });
}
