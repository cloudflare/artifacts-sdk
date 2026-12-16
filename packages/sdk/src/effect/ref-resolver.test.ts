import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactsError, createArtifactsError } from '../errors.js';
import type { ArtifactRefs } from '../types.js';
import type { RefsEntry } from './object-cache.js';
import { makeRefResolver } from './ref-resolver.js';

const hash = (c: string) => c.repeat(40);
const branches = (...names: Array<string>) => names.map((name, i) => ({ name, hash: hash(String(i + 1)) }));

/** A resolver over a plain cache and a server whose ref list a test can change; counts ref reads. */
function setup(server: ArtifactRefs | ArtifactsError, commits: Array<string> = []) {
  const state = { server, cached: undefined as RefsEntry | undefined, reads: 0 };
  const resolver = makeRefResolver({
    cache: { refs: () => state.cached, commitHashes: () => commits },
    listRefs: () =>
      Effect.suspend(() => {
        state.reads++;
        const refs = state.server;
        if (refs instanceof ArtifactsError) {
          return Effect.fail(refs);
        }
        // As the object cache: a list with no default branch is not kept.
        state.cached = refs.defaultBranch === null ? undefined : { refs, readAt: Date.now() };
        return Effect.succeed(refs);
      }),
  });
  return { state, resolver };
}
const run = <A>(effect: Effect.Effect<A, ArtifactsError>) => Effect.runPromise(effect);
const failure = <A>(effect: Effect.Effect<A, ArtifactsError>) => Effect.runPromise(Effect.flip(effect));

afterEach(() => {
  vi.useRealTimers();
});

describe('ref resolver', () => {
  it('translates each ref form: qualified refs and HEAD become their advertised tip hash', async () => {
    const { state, resolver } = setup({
      defaultBranch: 'master',
      branches: branches('master', 'feature/x', 'cafe'),
      tags: [
        { name: 'master', hash: hash('9') },
        { name: 'v1.0', hash: hash('8') },
      ],
    });
    for (const ref of [undefined, '', 'HEAD']) {
      expect(await run(resolver.resolve('ns', 'app', ref, 'listCommits', 'log'))).toBeUndefined();
    }
    expect(state.reads).toBe(0);
    expect(() => resolver.resolveNow('ns', 'app', 'refs/tags/master', 'getRawFileUrl')).toThrow('read refs() first');
    // Never the short name, which git reads as the same-named tag.
    expect(await run(resolver.resolve('ns', 'app', 'HEAD', 'getFile', 'name'))).toBe(hash('1'));
    expect(resolver.resolveNow('ns', 'app', 'HEAD', 'getRawFileUrl')).toBe(hash('1'));
    expect(await run(resolver.resolve('ns', 'app', 'refs/heads/master', 'getFile', 'name'))).toBe(hash('1'));
    expect(await run(resolver.resolve('ns', 'app', 'refs/tags/master', 'getFile', 'name'))).toBe(hash('9'));
    expect(resolver.resolveNow('ns', 'app', 'refs/tags/master', 'getRawFileUrl')).toBe(hash('9'));
    expect(await run(resolver.resolve('ns', 'app', 'refs/heads/feature/x', 'getFile', 'name'))).toBe(hash('2'));
    expect(resolver.resolveNow('ns', 'app', 'refs/heads/feature/x', 'getRawFileUrl')).toBe(hash('2'));
    expect(await run(resolver.resolve('ns', 'app', 'refs/tags/v1.0', 'listCommits', 'log'))).toBe(hash('8'));
    // `refs/heads/` says `cafe` is a branch, not a short hash.
    expect(await run(resolver.resolve('ns', 'app', 'refs/heads/cafe', 'listCommits', 'log'))).toBe(hash('3'));
    expect(await run(resolver.resolve('ns', 'app', hash('A'), 'getFile', 'name'))).toBe(hash('a'));
    expect(await run(resolver.resolve('ns', 'app', hash('A'), 'getCommit', { hash: '' }))).toBe(hash('a'));
    expect(await failure(resolver.resolve('ns', 'app', 'refs/pull/1/head', 'getFile', 'name'))).toMatchObject({ status: 400, message: expect.stringContaining('branches and tags only') });
    expect(await failure(resolver.resolve('ns', 'app', '.', 'getFile', 'name'))).toMatchObject({ status: 400 });
    expect(state.reads).toBe(1);
    expect(await failure(resolver.resolve('ns', 'app', 'refs/tags/nope', 'getFile', 'name'))).toMatchObject({ status: 404, message: 'Ref "refs/tags/nope" not found' });
    expect(state.reads).toBe(2);
  });

  it('expands short hashes from refs and cached commits, async and at once, and keeps a hex branch a name', async () => {
    const refs = { defaultBranch: 'main', branches: branches('main', 'cafe'), tags: [] };
    const { state, resolver } = setup(refs, [`abcdef${'0'.repeat(34)}`, `abcd12${'0'.repeat(34)}`]);
    expect(() => resolver.resolveNow('ns', 'app', 'HEAD', 'getRawFileUrl')).toThrow('read refs() first');
    state.cached = { refs, readAt: 0 };

    for (const resolve of [(ref: string) => run(resolver.resolve('ns', 'app', ref, 'getFile', 'name')), async (ref: string) => resolver.resolveNow('ns', 'app', ref, 'getFile')]) {
      expect(await resolve('1111111')).toBe(hash('1'));
      expect(await resolve('abcdef0')).toBe(`abcdef${'0'.repeat(34)}`);
      expect(await resolve('cafe')).toBe('cafe');
      // A URL cannot wait for a request, so HEAD comes from a list of any age.
      expect(await resolve('HEAD')).toBe(hash('1'));
      await expect(resolve('abcd')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('matches 2 commits') });
      await expect(resolve('deadbee')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('looks like a short commit hash') });
    }
    // Two reads, both async: HEAD past its window, and `deadbee`. The sync path never reads.
    expect(state.reads).toBe(2);

    const instead = 'Call listCommits instead.';
    expect(await run(resolver.resolve('ns', 'app', '1111111', 'getCommit', { hash: instead }))).toBe(hash('1'));
    for (const value of ['main', 'cafe', 'deadbee']) {
      expect(await failure(resolver.resolve('ns', 'app', value, 'getCommit', { hash: instead }))).toMatchObject({ status: 400, message: expect.stringContaining(instead) });
    }
    // A failed ref lookup surfaces its own error instead of the short-hash 400.
    state.server = createArtifactsError('upstream', 500);
    expect(await failure(resolver.resolve('ns', 'app', 'deadbee', 'getFile', 'name'))).toMatchObject({ status: 500 });
    state.cached = undefined;
    state.server = createArtifactsError('session expired', 401);
    expect(await failure(resolver.resolve('ns', 'app', 'cafe', 'listCommits', 'log'))).toMatchObject({ status: 401 });
  });

  it('HEAD follows the repo: no default branch yet, a repo made again, a default branch that moved', async () => {
    const { state, resolver } = setup({ defaultBranch: null, branches: [], tags: [] });
    const head = () =>
      run(
        resolver.readAt('ns', 'app', 'HEAD', 'getFile', (tip) => {
          const branch = (state.server as ArtifactRefs).branches.find((b) => b.hash === tip);
          return branch ? Effect.succeed(`on ${branch.name}`) : Effect.fail(createArtifactsError('File not found', 404));
        })
      ).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(await head()).toMatch(/has no default branch yet/);
    state.server = { defaultBranch: 'main', branches: [{ name: 'main', hash: hash('1') }], tags: [] };
    expect(await head()).toBe('on main');
    // Made again with only `trunk`: the cached tip is a 404, so refs are read again once.
    state.server = { defaultBranch: 'trunk', branches: [{ name: 'trunk', hash: hash('2') }], tags: [] };
    expect(await head()).toBe('on trunk');
    // HEAD moves back to `main` while `trunk` still exists: the cached tip lasts 30 s.
    state.server = { defaultBranch: 'main', branches: [{ name: 'main', hash: hash('3') }, { name: 'trunk', hash: hash('2') }], tags: [] };
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await head()).toBe('on trunk');
    vi.setSystemTime(Date.now() + 31_000);
    expect(await head()).toBe('on main');
    expect(state.reads).toBe(4);
  });

  it('a branch or tag tip from the cached list is read again after a 404, once, and only when it moved', async () => {
    const { state, resolver } = setup({ defaultBranch: 'main', branches: [{ name: 'main', hash: hash('1') }], tags: [{ name: 'v1', hash: hash('8') }] });
    expect(await run(resolver.resolve('ns', 'app', 'refs/heads/main', 'getFile', 'name'))).toBe(hash('1'));
    state.server = { defaultBranch: 'main', branches: [{ name: 'main', hash: hash('2') }], tags: [{ name: 'v1', hash: hash('8') }] };
    const seen: Array<string> = [];
    const readAt = (ref: string) =>
      run(
        resolver.readAt('ns', 'app', ref, 'getFile', (tip) => {
          seen.push(tip);
          return tip === hash('2') ? Effect.succeed('fresh') : Effect.fail(createArtifactsError('File not found', 404));
        })
      ).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(await readAt('refs/heads/main')).toBe('fresh');
    expect(seen).toEqual([hash('1'), hash('2')]);
    // A tag that did not move: its 404 is the file's.
    seen.length = 0;
    expect(await readAt('refs/tags/v1')).toBe('File not found');
    expect(seen).toEqual([hash('8')]);
    expect(state.reads).toBe(3);
  });

  it('reports an unknown ref on file 404 instead of blaming the file, while keeping genuine file 404s', async () => {
    const { state, resolver } = setup({ defaultBranch: 'master', branches: branches('master'), tags: [] });
    const file404 = createArtifactsError('File "README.md" not found', 404);
    const read = () => Effect.fail(file404);

    // Unknown branch name -> Ref not found.
    expect(await failure(resolver.readAt('ns', 'app', 'main', 'getFile', read))).toMatchObject({ status: 404, message: 'Ref "main" not found' });
    // Existing branch name -> original file 404 (reuses the ref list just read).
    expect(await failure(resolver.readAt('ns', 'app', 'master', 'getFile', read))).toBe(file404);
    expect(state.reads).toBe(1);
    // A 40-char commit hash is not checked against branch/tag tips.
    expect(await failure(resolver.readAt('ns', 'app', hash('a'), 'getFile', read))).toBe(file404);
    expect(state.reads).toBe(1);
    // If the ref-list check itself fails, keep the original 404.
    state.cached = undefined;
    state.server = createArtifactsError('upstream', 500);
    expect(await failure(resolver.readAt('ns', 'app', 'main', 'getFile', read))).toBe(file404);
  });
});
