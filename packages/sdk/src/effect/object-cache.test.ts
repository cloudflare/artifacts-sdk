import { Effect } from 'effect';
import { describe, expect, it } from 'vite-plus/test';
import type { ArtifactRefs } from '../types.js';
import { makeObjectCache } from './object-cache.js';
import type { ObjectCache, ObjectCacheWriter } from './object-cache.js';

const who = { name: 'A', email: 'a@example.com' };
const commit = (hash: string) => ({ hash, treeHash: hash, message: '', author: who, committer: who, parents: [], authoredAt: '', committedAt: '' });
const refsWith = (n: number, defaultBranch: string | null = 'main'): ArtifactRefs => ({
  defaultBranch,
  branches: Array.from({ length: n }, (_, i) => ({ name: `b${i}`, hash: 'a'.repeat(40) })),
  tags: [],
});
const write = (objects: ObjectCache, use: (cache: ObjectCacheWriter) => void) =>
  Effect.runPromise(objects.within((cache) => Effect.sync(() => use(cache))));
const tick = () => Effect.runPromise(Effect.yieldNow);
const putRefs = (objects: ObjectCache, ns: string, repo: string, refs: ArtifactRefs) => Effect.runPromise(objects.readRefs(ns, repo, Effect.succeed(refs)));

describe('object cache', () => {
  it('returns a ref list without keeping it by default', async () => {
    const objects = makeObjectCache();
    const refs = refsWith(1);
    expect(await putRefs(objects, 'ns', 'r', refs)).toEqual(refs);
    expect(objects.refs('ns', 'r')).toBeUndefined();
  });

  it('drops a write from a read that began before a forget, or that already ended', async () => {
    for (const scope of [undefined, { namespace: 'ns' }, { namespace: 'ns', repo: 'r' }]) {
      const objects = makeObjectCache({ refCacheTtlMs: 30_000 });
      let ended: ObjectCacheWriter | undefined;
      await write(objects, (cache) => {
        objects.forget(scope);
        cache.put('blob', 'ns', 'r', 'late', new Uint8Array(1));
      });
      await Effect.runPromise(objects.readRefs('ns', 'r', Effect.sync(() => (objects.forget(scope), refsWith(1)))));
      await write(objects, (cache) => {
        cache.put('blob', 'ns', 'r', 'next', new Uint8Array(1));
        ended = cache;
      });
      ended?.put('blob', 'ns', 'r', 'leaked', new Uint8Array(1));
      expect([objects.get('blob', 'ns', 'r', 'late'), objects.refs('ns', 'r'), objects.get('blob', 'ns', 'r', 'leaked')]).toEqual([undefined, undefined, undefined]);
      expect(objects.get('blob', 'ns', 'r', 'next')).toBeDefined();
    }
  });

  it('forgets one repo, or every repo of a namespace, of every kind', async () => {
    const objects = makeObjectCache({ refCacheTtlMs: 30_000 });
    const repos = [['a', 'r'], ['a', 'r2'], ['a', 'r-x'], ['b', 'r']] as const;
    await write(objects, (cache) => {
      for (const [ns, repo] of repos) {
        cache.put('commit', ns, repo, `${ns}-${repo}`, commit(`${ns}-${repo}`));
        cache.put('tree', ns, repo, 'h', []);
        cache.put('blob', ns, repo, 'h', new Uint8Array(1));
      }
    });
    for (const [ns, repo] of repos) {
      await putRefs(objects, ns, repo, refsWith(1));
    }
    const left = () =>
      repos.map(([ns, repo]) =>
        [objects.get('commit', ns, repo, `${ns}-${repo}`), objects.get('tree', ns, repo, 'h'), objects.get('blob', ns, repo, 'h'), objects.refs(ns, repo)].filter(Boolean).length
      );
    objects.forget({ namespace: 'a', repo: 'r' });
    expect(left()).toEqual([0, 4, 4, 4]);
    objects.forget({ namespace: 'a' });
    expect(left()).toEqual([0, 0, 0, 4]);
    objects.forget();
    expect(left()).toEqual([0, 0, 0, 0]);
  });

  it('keeps within its limits: oldest out first, nothing too heavy, nothing at size 0, no list for an empty repo', async () => {
    const objects = makeObjectCache({ refCacheTtlMs: 30_000, blobCacheSize: 2, blobCacheBytes: 10, treeCacheSize: 0 });
    const blobs = () => ['a', 'b', 'c', 'd', 'huge'].filter((hash) => objects.get('blob', 'ns', 'r', hash));
    await write(objects, (cache) => {
      cache.put('blob', 'ns', 'r', 'a', new Uint8Array(1));
      cache.put('blob', 'ns', 'r', 'b', new Uint8Array(1));
    });
    objects.get('blob', 'ns', 'r', 'a');
    await write(objects, (cache) => {
      cache.put('blob', 'ns', 'r', 'c', new Uint8Array(1));
      cache.put('tree', 'ns', 'r', 't', []);
    });
    expect(blobs()).toEqual(['a', 'c']);
    await write(objects, (cache) => cache.put('blob', 'ns', 'r', 'd', new Uint8Array(9)));
    await write(objects, (cache) => cache.put('blob', 'ns', 'r', 'huge', new Uint8Array(11)));
    expect(blobs()).toEqual(['c', 'd']);
    expect(objects.get('tree', 'ns', 'r', 't')).toBeUndefined();

    // Five lists of 20,000 refs (plus one each for the list) pass the 100,000 budget: the first goes.
    for (let i = 0; i < 5; i++) {
      await putRefs(objects, 'ns', `r${i}`, refsWith(20_000));
    }
    await putRefs(objects, 'ns', 'r4', refsWith(0, null));
    expect([0, 1, 4].map((i) => objects.refs('ns', `r${i}`) !== undefined)).toEqual([false, true, false]);
  });

  it('shares one ref read per repo until a forgetRefs, and stops it once every caller has', async () => {
    const objects = makeObjectCache({ refCacheTtlMs: 30_000 });
    const requests: Array<(refs: ArtifactRefs) => void> = [];
    let stopped = 0;
    const request = Effect.callback<ArtifactRefs>((resume) => {
      requests.push((refs) => resume(Effect.succeed(refs)));
      return Effect.sync(() => {
        stopped++;
      });
    });
    const first = Effect.runPromise(objects.readRefs('ns', 'r', request));
    const second = Effect.runFork(objects.readRefs('ns', 'r', request));
    await tick();
    expect(requests).toHaveLength(1);
    // One caller leaving keeps the read for the other.
    second.interruptUnsafe();
    objects.forgetRefs('ns', 'r');
    const third = Effect.runPromise(objects.readRefs('ns', 'r', request));
    await tick();
    expect(requests).toHaveLength(2);
    requests[1]?.(refsWith(2));
    requests[0]?.(refsWith(1));
    expect([(await first).branches.length, (await third).branches.length]).toEqual([1, 2]);
    // The read that began before the forget answered its caller but kept nothing.
    expect(objects.refs('ns', 'r')?.refs.branches).toHaveLength(2);
    expect(stopped).toBe(0);

    const last = Effect.runFork(objects.readRefs('ns', 'r', request));
    await tick();
    last.interruptUnsafe();
    expect(stopped).toBe(1);
  });
});
