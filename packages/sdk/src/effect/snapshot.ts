import { Effect } from 'effect';
import { ArtifactsError, ArtifactsNotFoundError, ArtifactsRefNotFoundError, createArtifactsError } from '../errors.js';
import { unknownOptionError } from '../options.js';
import { FULL_HASH_RE, checkedTip, planRevision } from '../revision.js';
import type { FileTreeOptions, ListCommitsParams } from '../types.js';
import type { ArtifactsEffectClient } from './index.js';

type Reads = Pick<ArtifactsEffectClient,
  'listRefs' | 'listCommits' | 'getCommit' | 'listFilePaths' | 'getFile' | 'getRawFile' | 'getRawFileUrl'
>;

type ByteLimit = { maxBytes?: number };

/** Only the selected commit can supply paths, bytes, URLs and history. */
export interface ArtifactsEffectSnapshot {
  readonly hash: string;
  readonly listFilePaths: (options?: FileTreeOptions) => ReturnType<Reads['listFilePaths']>;
  readonly getFile: (path: string, options?: ByteLimit) => ReturnType<Reads['getFile']>;
  readonly getRawFile: (path: string, options?: ByteLimit) => ReturnType<Reads['getRawFile']>;
  readonly getRawFileUrl: (path: string) => string | null;
  readonly listCommits: (params?: Omit<ListCommitsParams, 'ref'>) => ReturnType<Reads['listCommits']>;
}

function fileRead<A>(
  method: string, options: ByteLimit | undefined, read: (maxBytes: number) => Effect.Effect<A, ArtifactsError>
) {
  const wrong = unknownOptionError(method, options, ['maxBytes']);
  return wrong ? Effect.fail(wrong) : read(options?.maxBytes ?? 4 * 1024 * 1024);
}

function atCommit(reads: Reads, namespace: string, repo: string, hash: string): ArtifactsEffectSnapshot {
  return Object.freeze<ArtifactsEffectSnapshot>({
    hash,
    listFilePaths: (options) => reads.listFilePaths(namespace, repo, { ref: hash }, options),
    getFile: (path, options) => fileRead('snapshot.getFile', options, (maxBytes) =>
      reads.getFile(namespace, repo, { ref: hash, path, maxBytes })),
    getRawFile: (path, options) => fileRead('snapshot.getRawFile', options, (maxBytes) =>
      reads.getRawFile(namespace, repo, { ref: hash, path, maxBytes })),
    getRawFileUrl: (path) => reads.getRawFileUrl(namespace, repo, { ref: hash, path }),
    listCommits: (params) => {
      const wrong = unknownOptionError('snapshot.listCommits', params, ['offset', 'limit']);
      return wrong ? Effect.fail(wrong) : reads.listCommits(namespace, repo, { ...params, ref: hash });
    },
  });
}

// A binding may return a 404 where another transport returns an empty log.
// Consult the refs only for those cases or a qualified name.
function resolveCommit(reads: Reads, namespace: string, repo: string, ref: string) {
  const fromRefs = (cause?: ArtifactsError) => Effect.gen(function* () {
    const tip = checkedTip(yield* reads.listRefs(namespace, repo), repo, ref, cause);
    if (tip instanceof ArtifactsError) {return yield* Effect.fail(tip);}
    if (!tip) {return yield* Effect.fail(new ArtifactsNotFoundError(`Repo "${repo}" has no commits`));}
    return tip;
  });
  const plan = planRevision(ref);
  if (plan.policy === 'fresh' && plan.source === 'refs') {return fromRefs();}
  const lookup = plan.policy === 'pinned'
    ? reads.getCommit(namespace, repo, plan.hash).pipe(Effect.map((commit) => commit.hash))
    : reads.listCommits(namespace, repo, { ref: plan.ref, limit: 1 }).pipe(Effect.map((page) => page.items[0]?.hash));
  return lookup.pipe(Effect.matchEffect({
    onFailure: (error) => error instanceof ArtifactsNotFoundError && !(error instanceof ArtifactsRefNotFoundError)
      ? fromRefs(error)
      : Effect.fail(error),
    onSuccess: (hash) => hash ? Effect.succeed(hash) : fromRefs(),
  }));
}

/** Resolve on each execution. No background refresh or second lookup by name. */
export function openSnapshot(reads: Reads, namespace: string, repo: string, ref = 'HEAD') {
  return Effect.gen(function* () {
    const hash = yield* resolveCommit(reads, namespace, repo, ref);
    if (!FULL_HASH_RE.test(hash)) {
      return yield* Effect.fail(createArtifactsError('Snapshot requires a full commit hash', 400));
    }
    return atCommit(reads, namespace, repo, hash);
  });
}
