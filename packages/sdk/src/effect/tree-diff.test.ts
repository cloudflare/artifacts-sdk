import { Effect } from 'effect';
import { describe, expect, it } from 'vite-plus/test';
import type { ArtifactTreeEntry, DiffOptions } from '../types.js';
import { diffTrees } from './tree-diff.js';

const hex = (n: number) => n.toString(16).padStart(40, '0');
const file = (name: string, hash: string, mode = '100644'): ArtifactTreeEntry => ({ name, mode, hash, type: 'blob' });
const dir = (name: string, hash: string): ArtifactTreeEntry => ({ name, mode: '40000', hash, type: 'tree' });
const EMPTY = hex(0);

/**
 * Trees and blobs from maps, counting reads. A blob over its cap is a
 * buffered answer (all of it downloaded), a stream of unknown length that
 * stops one byte past the cap, or a stream whose length says no up front.
 */
function memoryReader(
  trees: Map<string, Array<ArtifactTreeEntry>>,
  blobs = new Map<string, Uint8Array>(),
  { streamed = new Set<string>(), sized = new Set<string>(), concurrency = 8, delayMs = 0 } = {}
) {
  const count = { trees: 0, blobs: 0, downloaded: 0, inFlight: 0, peak: 0 };
  const reader = {
    concurrency,
    tree: (hash: string) =>
      Effect.promise(async () => {
        count.trees++;
        count.peak = Math.max(count.peak, ++count.inFlight);
        await new Promise((resolve) => {
          setTimeout(resolve, delayMs);
        });
        count.inFlight--;
        return trees.get(hash) ?? [];
      }),
    blob: (hash: string, cap: number) =>
      Effect.sync(() => {
        const bytes = blobs.get(hash) ?? new Uint8Array();
        const fits = bytes.byteLength <= cap;
        const read = fits ? bytes.byteLength : sized.has(hash) ? 0 : streamed.has(hash) ? cap + 1 : bytes.byteLength;
        count.blobs++;
        count.downloaded += read;
        return { bytes: fits ? bytes : null, read };
      }),
  };
  const diff = (oldTree: string | null, newTree: string, options?: DiffOptions) => Effect.runPromise(diffTrees(reader, oldTree, newTree, options));
  return { count, diff };
}

describe('diffTrees', () => {
  it('walks only what changed, a mode or a file that became a folder too, within its tree, path and file limits', async () => {
    const [same, oldRoot, newRoot, oldP, newX] = [1, 2, 3, 4, 5].map(hex);
    const trees = new Map([
      [same ?? '', [file('a', hex(10))]],
      [oldRoot ?? '', [dir('same', same ?? ''), file('run.sh', hex(11)), file('x', hex(12)), dir('p', oldP ?? '')]],
      [newRoot ?? '', [dir('same', same ?? ''), file('run.sh', hex(11), '100755'), dir('x', newX ?? ''), file('p', hex(13))]],
      [oldP ?? '', [file('q', hex(14))]],
      [newX ?? '', [file('inner', hex(15))]],
    ]);
    const { count, diff } = memoryReader(trees);
    const changed = await diff(oldRoot ?? '', newRoot ?? '');
    expect(changed.files.map((f) => [f.path, f.status, f.oldMode, f.newMode]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ['p', 'added', null, '100644'],
      ['p/q', 'deleted', '100644', null],
      ['run.sh', 'modified', '100644', '100755'],
      ['x', 'deleted', '100644', null],
      ['x/inner', 'added', null, '100644'],
    ]);
    expect(changed.stats.filesChanged).toBe(5);
    // Both roots, `p` and `x`: the equal `same` folder is never read.
    expect(count.trees).toBe(4);
    expect((await diff(oldRoot ?? '', oldRoot ?? '')).files).toEqual([]);
    expect(count.trees).toBe(4);
    expect(await diff(oldRoot ?? '', newRoot ?? '', { maxFiles: 2 })).toMatchObject({ truncated: true, omittedFiles: 3 });
    await expect(diff(oldRoot ?? '', newRoot ?? '', { maxTreeReads: 3 })).rejects.toMatchObject({ status: 413, message: expect.stringContaining('maxTreeReads') });

    // One folder of 100 files, shared by 300 folders: 30,000 changed paths.
    const shared = hex(20);
    trees.set(shared, Array.from({ length: 100 }, (_, i) => file(`f${i}`, hex(100 + i))));
    trees.set(hex(21), Array.from({ length: 300 }, (_, i) => dir(`d${i}`, shared)));
    await expect(diff(EMPTY, hex(21))).rejects.toMatchObject({ status: 413, message: expect.stringContaining('maxChangedPaths') });
  });

  it('maxTotalBytes counts the files shown: small files fit, and a file over maxBlobBytes spends none of it', async () => {
    // Twenty 410-byte files.
    const small = Array.from({ length: 20 }, (_, i) => file(`f${i}`, hex(100 + i)));
    const blobs = new Map(small.map((f) => [f.hash, new TextEncoder().encode(`${f.hash}\n`.repeat(10))]));
    const big = hex(9000);
    blobs.set(big, new Uint8Array(900));
    const trees = new Map([
      [hex(1), small],
      [hex(2), [file('a-big.bin', big), ...small.slice(0, 2)]],
    ]);
    const { count, diff } = memoryReader(trees, blobs, { streamed: new Set([big]) });
    const spent = await diff(EMPTY, hex(1), { maxTotalBytes: 1000 });
    // Two fit, a third is read only up to what is left, and the other 17 not at all.
    expect(spent.files.filter((f) => f.kind === 'text')).toHaveLength(2);
    expect(count.blobs).toBe(3);
    const fits = await diff(EMPTY, hex(1), { maxTotalBytes: 256 * 1024 });
    expect(fits.files.every((f) => f.kind === 'text')).toBe(true);
    const assets = await diff(EMPTY, hex(2), { maxBlobBytes: 500, maxTotalBytes: 1000 });
    expect(assets.files.map((f) => [f.path, f.kind])).toEqual([['a-big.bin', 'too_large'], ['f0', 'text'], ['f1', 'text']]);
  });

  it('downloads at most about twice maxTotalBytes, even when big sides follow small sides it showed', async () => {
    // Nine files whose old side fits and whose new side is too big, then ten small new files.
    const pairs = Array.from({ length: 9 }, (_, i) => i);
    const blobs = new Map<string, Uint8Array>();
    const streamed = new Set<string>();
    for (const i of pairs) {
      blobs.set(hex(100 + i), new TextEncoder().encode(`${'x'.repeat(499)}\n`));
      blobs.set(hex(200 + i), new Uint8Array(10_000));
      streamed.add(hex(200 + i));
    }
    for (let i = 0; i < 10; i++) {
      blobs.set(hex(300 + i), new TextEncoder().encode(`${'y'.repeat(499)}\n`));
    }
    const trees = new Map([
      [hex(1), pairs.map((i) => file(`a${i}`, hex(100 + i)))],
      [hex(2), [...pairs.map((i) => file(`a${i}`, hex(200 + i))), ...Array.from({ length: 10 }, (_, i) => file(`b${i}`, hex(300 + i)))]],
    ]);
    const { count, diff } = memoryReader(trees, blobs, { streamed });
    const changed = await diff(hex(1), hex(2), { maxBlobBytes: 500, maxTotalBytes: 5000 });
    expect(changed.files).toHaveLength(19);
    expect(count.downloaded).toBeLessThanOrEqual(2 * 5000 + 500);
  });

  it('downloads at most about twice maxTotalBytes when a too-big side and a small one are read in the same batch', async () => {
    // Forty files shrink from 10,000 bytes, whose length says no up front, to 500.
    const blobs = new Map<string, Uint8Array>();
    for (let i = 0; i < 40; i++) {
      blobs.set(hex(100 + i), new Uint8Array(10_000));
      blobs.set(hex(200 + i), new TextEncoder().encode(`${'x'.repeat(499)}\n`));
    }
    const trees = new Map([
      [hex(1), Array.from({ length: 40 }, (_, i) => file(`a${i}`, hex(100 + i)))],
      [hex(2), Array.from({ length: 40 }, (_, i) => file(`a${i}`, hex(200 + i)))],
    ]);
    const { count, diff } = memoryReader(trees, blobs, { sized: new Set(Array.from({ length: 40 }, (_, i) => hex(100 + i))) });
    const changed = await diff(hex(1), hex(2), { maxBlobBytes: 500, maxTotalBytes: 5000 });
    expect(changed.files.every((f) => f.kind === 'too_large')).toBe(true);
    expect(count.downloaded).toBeLessThanOrEqual(2 * 5000 + 500);
  });

  it('keeps concurrency tree reads in flight across every level', async () => {
    // 10 folders of 10 folders, each holding one file.
    const trees = new Map<string, Array<ArtifactTreeEntry>>([[hex(1), Array.from({ length: 10 }, (_, i) => dir(`d${i}`, hex(100 + i)))]]);
    for (let i = 0; i < 10; i++) {
      trees.set(hex(100 + i), Array.from({ length: 10 }, (_, j) => dir(`p${j}`, hex(1000 + i * 10 + j))));
      for (let j = 0; j < 10; j++) {
        trees.set(hex(1000 + i * 10 + j), [file('a.ts', hex(5000 + i * 10 + j))]);
      }
    }
    const { count, diff } = memoryReader(trees, new Map(), { concurrency: 4, delayMs: 1 });
    expect((await diff(EMPTY, hex(1), { maxFiles: 0 })).omittedFiles).toBe(100);
    expect(count.peak).toBeLessThanOrEqual(4);
    expect(count.peak).toBeGreaterThan(1);
  });
});
