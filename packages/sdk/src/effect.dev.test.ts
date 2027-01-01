import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vite-plus/test';
import { createArtifactsClient } from './client.js';
import {
  ArtifactsService,
  makeArtifactsLayer,
  makeTransportLayer,
} from './effect/index.js';
import { createArtifactsError } from './errors.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from './transport.js';
import type { ArtifactCommitWire } from './server/index.js';
import type { ArtifactTreeEntry } from './types.js';

const sha = (label: string) => Array.from(new TextEncoder().encode(label), (byte) => byte.toString(16).padStart(2, '0')).join('').padEnd(40, '0').slice(0, 40);

describe('[dev] Effect v4 retry, interruption, subtree pruning, and perf', () => {
  it('retries transient 429/503 GETs and never retries 404 or POST mutations', async () => {
    let getAttempts = 0;
    let postAttempts = 0;
    let notFoundAttempts = 0;

    const flakyTransport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        if (req.path === '/namespaces' && req.method === 'GET') {
          getAttempts++;
          if (getAttempts < 3) {
            throw createArtifactsError('Rate limited', 429);
          }
          return { data: [{ namespace: 'recovered' }] as T };
        }
        if (req.path === '/namespaces' && req.method === 'POST') {
          postAttempts++;
          throw createArtifactsError('Upstream 503', 503);
        }
        if (req.path === '/namespaces/missing') {
          notFoundAttempts++;
          throw createArtifactsError('Not found', 404);
        }
        throw createArtifactsError('Unexpected', 500);
      },
    };

    const client = createArtifactsClient({
      transport: flakyTransport,
      engine: { maxRetries: 2 },
    });

    const ns = await client.listNamespaces();
    expect(ns.items[0]?.namespace).toBe('recovered');
    expect(getAttempts).toBe(3);

    await expect(client.createNamespace({ namespace: 'xx' })).rejects.toThrow('Upstream 503');
    expect(postAttempts).toBe(1);

    // Typed catchTag on 404
    const layer = makeArtifactsLayer().pipe(Layer.provide(makeTransportLayer(flakyTransport)));
    const caught = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* ArtifactsService;
        return yield* svc.getNamespace('missing');
      }).pipe(
        Effect.catchTag('ArtifactsNotFoundError', (err) => Effect.succeed(`handled:${err.status}`)),
        Effect.provide(layer)
      )
    );
    expect(caught).toBe('handled:404');
    expect(notFoundAttempts).toBe(1);
  });

  it('prunes unchanged subtrees during getCommitDiff and caches immutable objects', async () => {
    const trees = new Map<string, Array<ArtifactTreeEntry>>();
    const blobs = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();

    const rootOldEntries: Array<ArtifactTreeEntry> = [];
    const rootNewEntries: Array<ArtifactTreeEntry> = [];

    // 9 identical directories + 1 changed directory
    for (let i = 0; i < 10; i++) {
      const dirName = `pkg-${i}`;
      const oldBlobSha = sha(`blobold${i}`);
      blobs.set(oldBlobSha, encoder.encode(`export const v = ${i};\n`));
      const oldDirSha = sha(`dirold${i}`);
      trees.set(oldDirSha, [{ name: 'index.ts', mode: '100644', hash: oldBlobSha, type: 'blob' }]);
      rootOldEntries.push({ name: dirName, mode: '040000', hash: oldDirSha, type: 'tree' });

      if (i === 5) {
        const newBlobSha = sha(`blobnew${i}`);
        blobs.set(newBlobSha, encoder.encode(`export const v = ${i + 100};\n`));
        const newDirSha = sha(`dirnew${i}`);
        trees.set(newDirSha, [{ name: 'index.ts', mode: '100644', hash: newBlobSha, type: 'blob' }]);
        rootNewEntries.push({ name: dirName, mode: '040000', hash: newDirSha, type: 'tree' });
      } else {
        // Identical tree SHA — should be pruned without fetching!
        rootNewEntries.push({ name: dirName, mode: '040000', hash: oldDirSha, type: 'tree' });
      }
    }

    const rootOldSha = sha('rootold');
    const rootNewSha = sha('rootnew');
    trees.set(rootOldSha, rootOldEntries);
    trees.set(rootNewSha, rootNewEntries);

    const c1: ArtifactCommitWire = {
      hash: sha('commit1'),
      treeHash: rootOldSha,
      message: 'base',
      author: { name: 'A', email: 'a@b.c' },
      committer: { name: 'A', email: 'a@b.c' },
      parents: [],
      authoredAt: 1000,
      committedAt: 1000,
    };
    const c2: ArtifactCommitWire = {
      ...c1,
      hash: sha('commit2'),
      treeHash: rootNewSha,
      message: 'update pkg-5',
      parents: [c1.hash],
    };

    const fetchedTreeHashes: Array<string> = [];
    let totalRequests = 0;

    const countingTransport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        totalRequests++;
        const segs = req.path.split('/').filter(Boolean);
        const action = segs[4];
        const hash = segs[5]!;
        if (action === 'commit') {
          return { data: (hash === c1.hash ? c1 : c2) as T };
        }
        if (action === 'tree') {
          fetchedTreeHashes.push(hash);
          return { data: trees.get(hash) as T };
        }
        if (action === 'blob') {
          return { data: blobs.get(hash) as T };
        }
        throw createArtifactsError('Not found', 404);
      },
    };

    const client = createArtifactsClient({ transport: countingTransport });
    const diff = await client.repo('ns', 'monorepo').commitDiff(c2.hash);

    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.path).toBe('pkg-5/index.ts');
    // Only rootOld, rootNew, dirOld5, dirNew5 were fetched — the 9 identical dirs were pruned!
    expect(fetchedTreeHashes).toHaveLength(4);

    // Second call should hit LRU caches and make ZERO transport calls
    const reqsBefore = totalRequests;
    const diff2 = await client.repo('ns', 'monorepo').commitDiff(c2.hash);
    expect(diff2.files).toHaveLength(1);
    expect(totalRequests).toBe(reqsBefore);
  });

  it('aborts in-flight requests cleanly via AbortSignal', async () => {
    const slowTransport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout')), 5000);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    };

    const client = createArtifactsClient({ transport: slowTransport });
    const controller = new AbortController();
    const promise = client.listNamespaces({}, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toThrow();
  });

  it('perf: diffs a 150-file tree with a 1,000-line modified file under 500ms', async () => {
    const encoder = new TextEncoder();
    const oldEntries: Array<ArtifactTreeEntry> = [];
    const newEntries: Array<ArtifactTreeEntry> = [];
    const blobs = new Map<string, Uint8Array>();

    for (let i = 0; i < 149; i++) {
      const h = sha(`same${i}`);
      const entry: ArtifactTreeEntry = { name: `file-${i}.ts`, mode: '100644', hash: h, type: 'blob' };
      oldEntries.push(entry);
      newEntries.push(entry);
    }

    const oldLarge = Array.from({ length: 1000 }, (_, i) => `export const line_${i} = ${i};`).join('\n') + '\n';
    const newLarge = oldLarge.replace('line_500 = 500', 'line_500 = 9999').replace('line_750 = 750', 'line_750 = 8888');
    const oldLargeSha = sha('oldlarge');
    const newLargeSha = sha('newlarge');
    blobs.set(oldLargeSha, encoder.encode(oldLarge));
    blobs.set(newLargeSha, encoder.encode(newLarge));
    oldEntries.push({ name: 'big.ts', mode: '100644', hash: oldLargeSha, type: 'blob' });
    newEntries.push({ name: 'big.ts', mode: '100644', hash: newLargeSha, type: 'blob' });

    const c1: ArtifactCommitWire = {
      hash: sha('perf1'),
      treeHash: sha('perftree1'),
      message: 'base',
      author: { name: 'A', email: 'a@b.c' },
      committer: { name: 'A', email: 'a@b.c' },
      parents: [],
      authoredAt: 1000,
      committedAt: 1000,
    };
    const c2: ArtifactCommitWire = { ...c1, hash: sha('perf2'), treeHash: sha('perftree2'), parents: [c1.hash] };

    const transport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        const segs = req.path.split('/').filter(Boolean);
        const action = segs[4];
        const hash = segs[5]!;
        if (action === 'commit') {return { data: (hash === c1.hash ? c1 : c2) as T };}
        if (action === 'tree') {return { data: (hash === c1.treeHash ? oldEntries : newEntries) as T };}
        if (action === 'blob') {return { data: blobs.get(hash) as T };}
        throw createArtifactsError('Not found', 404);
      },
    };

    const client = createArtifactsClient({ transport });
    const start = performance.now();
    const diff = await client.repo('ns', 'perf').commitDiff(c2.hash);
    const elapsedMs = performance.now() - start;

    expect(diff.files).toHaveLength(1);
    expect(diff.stats.additions).toBe(2);
    expect(diff.stats.deletions).toBe(2);
    expect(elapsedMs).toBeLessThan(500);
  });
  it('rejects a commit with a malformed timestamp as a typed error, before any UI sees it', async () => {
    const transport: ArtifactsTransport = {
      async request<T>(): Promise<TransportResponse<T>> {
        return { data: [{ hash: sha('bad'), authoredAt: 'yesterday', committedAt: 1 }] as T };
      },
    };
    const client = createArtifactsClient({ transport });
    await expect(client.listCommits('ns', 'repo')).rejects.toMatchObject({
      _tag: 'ArtifactsError',
      message: `Artifacts API sent an invalid authoredAt for commit ${sha('bad')}`,
    });
  });
});
