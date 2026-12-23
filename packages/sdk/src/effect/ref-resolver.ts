import { Clock, Effect } from 'effect';
import { ArtifactsError, ArtifactsRefNotFoundError, createArtifactsError } from '../errors.js';
import type { ArtifactRefs } from '../types.js';
import { FULL_HASH_RE, QUALIFIED_REF_RE, planRevision } from '../revision.js';
import type { ObjectCache } from './object-cache.js';

/** How long a client trusts the tips of a ref list it read; past this, a branch or `HEAD` read reads the list again. */
const REFS_WINDOW_MS = 30_000;
/**
 * What a caller needs back: a ref Artifacts resolves (`HEAD` becomes the
 * default branch's tip hash), the same but `undefined` for `HEAD` (`log`
 * reads git `HEAD` itself), or a full commit hash, with what to call instead
 * for the 400.
 */
export type RefWant = 'name' | 'log' | { readonly hash: string };

export interface RefResolverDeps {
  readonly cache: Pick<ObjectCache, 'refs'>;
  readonly listRefs: (namespace: string, repo: string) => Effect.Effect<ArtifactRefs, ArtifactsError>;
}

/**
 * The one place a caller's ref becomes one Artifacts resolves. Artifacts
 * resolves only short branch and tag names and full hashes: `HEAD` and
 * `refs/heads/…` answer an empty log or a 404 there, and a short hash nothing.
 * So `refs/heads/…`, `refs/tags/…` and `HEAD` become the commit hash their ref
 * list advertises (a short name could mean a same-named tag, or a hash), a
 * full hash is lowercased, and log receives no ref for HEAD. Always send
 * unqualified names as written, even when they look like commit prefixes.
 */
export interface RefResolver {
  resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: 'log'): Effect.Effect<string | undefined, ArtifactsError>;
  resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: Exclude<RefWant, 'log'>): Effect.Effect<string, ArtifactsError>;
  /** Only what the cache knows, for a call that must answer at once (a URL): `HEAD` from the last ref list of any age. Throws the 400s. */
  resolveNow(namespace: string, repo: string, ref: string, call: string): string;
  /**
   * `read` at the resolved ref. When a branch, tag or `HEAD` tip came from the
   * cached list and the read is a 404, the ref may have moved (a push, a repo
   * made again with another default branch): the list is read again and, if
   * the tip is another commit now, `read` runs once more there.
   */
  readAt<A>(
    namespace: string,
    repo: string,
    ref: string | undefined,
    call: string,
    read: (name: string) => Effect.Effect<A, ArtifactsError>
  ): Effect.Effect<A, ArtifactsError>;
}

type RefForm =
  /** Omitted, `''` or `HEAD`: the repo's real default branch (git `HEAD`). */
  | { kind: 'default' }
  /** A qualified `refs/heads/…` or `refs/tags/…`: its tip in its own advertised list. */
  | { kind: 'qualified'; ref: string }
  /** An unqualified name or full hash. */
  | { kind: 'exact'; ref: string }
  | { kind: 'bad'; error: ArtifactsError };

/** What a ref list says: a name, an error, or `ASK` when only a fresh ref list can tell. */
type Answer = { ref: string | undefined } | ArtifactsError | typeof ASK;
const ASK = 'ask refs';

function noDefaultBranch(repo: string): ArtifactsError {
  return createArtifactsError(`Repo "${repo}" has no default branch yet: it has no commits`, 404);
}

function refNotFound(ref: string): ArtifactsError {
  return new ArtifactsRefNotFoundError(`Ref "${ref}" not found`);
}

function hasRef(refs: ArtifactRefs, name: string): boolean {
  return refs.branches.some((entry) => entry.name === name) || refs.tags.some((entry) => entry.name === name);
}

function notAHash(value: string, call: string, instead: string): ArtifactsError {
  return createArtifactsError(`${call} takes a full 40-character commit hash, not "${value}". ${instead}`, 400);
}

function settle(answer: Exclude<Answer, typeof ASK>): Effect.Effect<string | undefined, ArtifactsError> {
  return answer instanceof ArtifactsError ? Effect.fail(answer) : Effect.succeed(answer.ref);
}

function refForm(ref: string | undefined, call: string, want: RefWant): RefForm {
  if (typeof want === 'object') {
    const value = ref ?? '';
    if (FULL_HASH_RE.test(value)) {
      return { kind: 'exact', ref: value.toLowerCase() };
    }
    return { kind: 'bad', error: notAHash(value, call, want.hash) };
  }
  if (ref === undefined || ref === '' || ref === 'HEAD') {
    return { kind: 'default' };
  }
  const full = QUALIFIED_REF_RE.exec(ref);
  if (!full && ref.startsWith('refs/')) {
    return { kind: 'bad', error: createArtifactsError(`${call}: Artifacts resolves branches and tags only: pass a branch or tag name, or a commit hash, not "${ref}"`, 400) };
  }
  const name = full?.[2] ?? ref;
  if (name === '.') {
    return { kind: 'bad', error: createArtifactsError(`${call}: "." is not a ref: pass a branch or tag name, or a commit hash`, 400) };
  }
  if (full) {
    return { kind: 'qualified', ref };
  }
  return { kind: 'exact', ref: name };
}

function decide(form: RefForm, want: RefWant, refs: ArtifactRefs | undefined): Answer {
  if (form.kind === 'bad') {return form.error;}
  const ref = form.kind === 'default' ? 'HEAD' : form.ref;
  const plan = planRevision(ref, refs, want === 'log' ? 'log' : 'read');
  if (plan.policy !== 'fresh') {return { ref: plan.hash };}
  return plan.source === 'refs' ? ASK : { ref: plan.ref };
}

export function makeRefResolver({ cache, listRefs }: RefResolverDeps): RefResolver {
  const refsInWindow = (namespace: string, repo: string, now: number): ArtifactRefs | undefined => {
    const entry = cache.refs(namespace, repo);
    return entry && now >= entry.readAt && now - entry.readAt < REFS_WINDOW_MS ? entry.refs : undefined;
  };

  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: 'log'): Effect.Effect<string | undefined, ArtifactsError>;
  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: Exclude<RefWant, 'log'>): Effect.Effect<string, ArtifactsError>;
  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: RefWant): Effect.Effect<string | undefined, ArtifactsError> {
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const form = refForm(ref, call, want);
      const known = decide(form, want, refsInWindow(namespace, repo, now));
      if (known !== ASK) {
        return settle(known);
      }
      return listRefs(namespace, repo).pipe(
        Effect.flatMap((refs) => {
          const fresh = decide(form, want, refs);
          if (fresh !== ASK) {
            return settle(fresh);
          }
          return Effect.fail(form.kind === 'qualified' ? refNotFound(form.ref) : noDefaultBranch(repo));
        })
      );
    });
  }

  return {
    resolve,
    resolveNow: (namespace, repo, ref, call) => {
      const want = 'name';
      const form = refForm(ref, call, want);
      const refs = cache.refs(namespace, repo)?.refs;
      const known = decide(form, want, refs);
      if (known === ASK) {
        if (form.kind === 'qualified') {
          throw createArtifactsError(`${call} cannot resolve "${form.ref}" without a request: read refs() first (useRefs), or pass a commit hash`, 400);
        }
        throw createArtifactsError(`${call} cannot look up the default branch without a request: read refs() first (useRefs), or pass the branch name`, 400);
      }
      if (known instanceof ArtifactsError) {
        throw known;
      }
      return known.ref ?? '';
    },
    readAt: (namespace, repo, ref, call, read) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const form = refForm(ref, call, 'name');
        const inWindow = refsInWindow(namespace, repo, now);
        const plan = planRevision(ref, inWindow, 'read');
        if (plan.policy !== 'cached') {
          return resolve(namespace, repo, ref, call, 'name').pipe(
            Effect.flatMap((resolved) =>
              read(resolved).pipe(
                Effect.catch((error) => {
                  if (!error.isNotFound || form.kind === 'default' || form.kind === 'qualified' || FULL_HASH_RE.test(resolved)) {
                    return Effect.fail(error);
                  }
                  if (inWindow && hasRef(inWindow, resolved)) {
                    return Effect.fail(error);
                  }
                  // Disambiguate a missing ref from a missing file; keep the original 404 if the ref check itself fails.
                  return listRefs(namespace, repo).pipe(
                    Effect.catch(() => Effect.fail(error)),
                    Effect.flatMap((refs) => Effect.fail(hasRef(refs, resolved) ? error : refNotFound(resolved)))
                  );
                })
              )
            )
          );
        }
        return read(plan.hash).pipe(
          Effect.catch((error) =>
            error.isNotFound
              ? listRefs(namespace, repo).pipe(
                  Effect.flatMap((refs) => {
                    const next = planRevision(ref, refs, 'read');
                    if (next.policy !== 'cached') {
                      return Effect.fail(form.kind === 'qualified' ? refNotFound(form.ref) : noDefaultBranch(repo));
                    }
                    return next.hash === plan.hash ? Effect.fail(error) : read(next.hash);
                  })
                )
              : Effect.fail(error)
          )
        );
      }),
  };
}
