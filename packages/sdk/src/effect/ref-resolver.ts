import { Effect } from 'effect';
import { ArtifactsError, ArtifactsRefNotFoundError, createArtifactsError } from '../errors.js';
import type { ArtifactRefs } from '../types.js';
import type { ObjectCache } from './object-cache.js';

/** How long a client trusts the tips of a ref list it read; past this, a branch or `HEAD` read reads the list again. */
const REFS_WINDOW_MS = 30_000;
// Artifacts hashes are 40 hex characters; letters past `f` are allowed for test fixtures.
const COMMIT_HASH_RE = /^[0-9a-z]{40}$/i;
/** A git short hash: 4 to 39 hex characters. A branch can look like one too (`cafe`). */
const SHORT_HASH_RE = /^[0-9a-f]{4,39}$/i;

/**
 * What a caller needs back: a ref Artifacts resolves (`HEAD` becomes the
 * default branch's tip hash), the same but `undefined` for `HEAD` (`log`
 * reads git `HEAD` itself), or a full commit hash, with what to call instead
 * for the 400.
 */
export type RefWant = 'name' | 'log' | { readonly hash: string };

export interface RefResolverDeps {
  readonly cache: Pick<ObjectCache, 'refs' | 'commitHashes'>;
  readonly listRefs: (namespace: string, repo: string) => Effect.Effect<ArtifactRefs, ArtifactsError>;
}

/**
 * The one place a caller's ref becomes one Artifacts resolves. Artifacts
 * resolves only short branch and tag names and full hashes: `HEAD` and
 * `refs/heads/…` answer an empty log or a 404 there, and a short hash nothing.
 * So `refs/heads/…`, `refs/tags/…` and `HEAD` become the commit hash their ref
 * list advertises (a short name could mean a same-named tag, or a hash), a
 * full hash is lowercased, a short hash is expanded from the refs and commits
 * this client has read (or a 400 says to pass the full one), and `log` gets
 * no ref for `HEAD` (git `HEAD`). A short name goes as it is: git reads a tag
 * first.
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
  | { kind: 'qualified'; space: 'heads' | 'tags'; name: string; raw: string }
  /** An unqualified branch or tag name, or a full hash: Artifacts resolves both as they are. */
  | { kind: 'exact'; ref: string }
  /** A short hash, or a branch or tag whose name looks like one. */
  | { kind: 'short'; value: string }
  | { kind: 'bad'; error: ArtifactsError };

/** What a ref list and the cached commits say: a name, an error, or `ASK` when only a fresh ref list can tell. */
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

function lookupQualified(refs: ArtifactRefs | undefined, space: 'heads' | 'tags', name: string): string | null {
  const entry = (space === 'heads' ? refs?.branches : refs?.tags)?.find((ref) => ref.name === name);
  return entry ? entry.hash.toLowerCase() : null;
}

function lookupDefault(refs: ArtifactRefs | undefined): string | null {
  return refs?.defaultBranch ? lookupQualified(refs, 'heads', refs.defaultBranch) : null;
}

function unknownShort(value: string, call: string): ArtifactsError {
  return createArtifactsError(
    `${call}: "${value}" looks like a short commit hash, and no branch, tag or commit this client has read matches it. Pass the full 40-character hash (from refs() or listCommits) or a branch or tag name.`,
    400
  );
}

function notAHash(value: string, call: string, instead: string): ArtifactsError {
  return createArtifactsError(`${call} takes a full 40-character commit hash, not "${value}". ${instead}`, 400);
}

/** What a short value is when even a fresh ref list does not know it. */
function unknown(value: string, call: string, want: RefWant): ArtifactsError {
  return typeof want === 'object' ? notAHash(value, call, want.hash) : unknownShort(value, call);
}

function settle(answer: Exclude<Answer, typeof ASK>): Effect.Effect<string | undefined, ArtifactsError> {
  return answer instanceof ArtifactsError ? Effect.fail(answer) : Effect.succeed(answer.ref);
}

function refForm(ref: string | undefined, call: string, want: RefWant): RefForm {
  if (typeof want === 'object') {
    const value = ref ?? '';
    if (COMMIT_HASH_RE.test(value)) {
      return { kind: 'exact', ref: value.toLowerCase() };
    }
    return SHORT_HASH_RE.test(value) ? { kind: 'short', value } : { kind: 'bad', error: notAHash(value, call, want.hash) };
  }
  if (ref === undefined || ref === '' || ref === 'HEAD') {
    return { kind: 'default' };
  }
  const full = /^refs\/(heads|tags)\/(.+)$/.exec(ref);
  if (!full && ref.startsWith('refs/')) {
    return { kind: 'bad', error: createArtifactsError(`${call}: Artifacts resolves branches and tags only: pass a branch or tag name, or a commit hash, not "${ref}"`, 400) };
  }
  const name = full?.[2] ?? ref;
  if (name === '.') {
    return { kind: 'bad', error: createArtifactsError(`${call}: "." is not a ref: pass a branch or tag name, or a commit hash`, 400) };
  }
  if (full) {
    return { kind: 'qualified', space: full[1] === 'heads' ? 'heads' : 'tags', name, raw: ref };
  }
  if (/^[0-9a-f]{40}$/i.test(name)) {
    return { kind: 'exact', ref: name.toLowerCase() };
  }
  return SHORT_HASH_RE.test(name) ? { kind: 'short', value: name } : { kind: 'exact', ref: name };
}

export function makeRefResolver({ cache, listRefs }: RefResolverDeps): RefResolver {
  /** What a short hash (or a name that looks like one) stands for; a 400 when it is ambiguous. */
  const matchShort = (namespace: string, repo: string, value: string, refs: ArtifactRefs | undefined): string | ArtifactsError | null => {
    if (refs && [...refs.branches, ...refs.tags].some((ref) => ref.name === value)) {
      return value;
    }
    const prefix = value.toLowerCase();
    const hashes = new Set([...(refs ? [...refs.branches, ...refs.tags].map((ref) => ref.hash) : []), ...cache.commitHashes(namespace, repo)]);
    const found = [...hashes].filter((hash) => hash.startsWith(prefix));
    if (found.length > 1) {
      return createArtifactsError(`"${value}" matches ${found.length} commits; pass more of the hash, or all 40 characters`, 400);
    }
    return found[0] ?? null;
  };

  /** The one switch: the answer from a ref list (and an in-window one for moving refs) plus the cached commits. */
  const decide = (
    namespace: string,
    repo: string,
    form: RefForm,
    call: string,
    want: RefWant,
    refs: ArtifactRefs | undefined,
    freshRefs: ArtifactRefs | undefined
  ): Answer => {
    switch (form.kind) {
      case 'bad':
        return form.error;
      case 'default': {
        if (want === 'log') {
          return { ref: undefined };
        }
        const hash = lookupDefault(freshRefs);
        return hash === null ? ASK : { ref: hash };
      }
      case 'qualified': {
        const hash = lookupQualified(freshRefs, form.space, form.name);
        return hash === null ? ASK : { ref: hash };
      }
      case 'exact':
        return { ref: form.ref };
      case 'short': {
        const match = matchShort(namespace, repo, form.value, refs);
        if (match === null || match instanceof ArtifactsError) {
          return match ?? ASK;
        }
        // A short value that is a branch name is no commit hash.
        return typeof want === 'object' && !COMMIT_HASH_RE.test(match) ? notAHash(form.value, call, want.hash) : { ref: match };
      }
    }
  };

  const refsInWindow = (namespace: string, repo: string): ArtifactRefs | undefined => {
    const entry = cache.refs(namespace, repo);
    return entry && Date.now() - entry.readAt < REFS_WINDOW_MS ? entry.refs : undefined;
  };

  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: 'log'): Effect.Effect<string | undefined, ArtifactsError>;
  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: Exclude<RefWant, 'log'>): Effect.Effect<string, ArtifactsError>;
  function resolve(namespace: string, repo: string, ref: string | undefined, call: string, want: RefWant): Effect.Effect<string | undefined, ArtifactsError> {
    return Effect.suspend(() => {
      const form = refForm(ref, call, want);
      const known = decide(namespace, repo, form, call, want, cache.refs(namespace, repo)?.refs, refsInWindow(namespace, repo));
      if (known !== ASK) {
        return settle(known);
      }
      return listRefs(namespace, repo).pipe(
        Effect.flatMap((refs) => {
          const fresh = decide(namespace, repo, form, call, want, refs, refs);
          if (fresh !== ASK) {
            return settle(fresh);
          }
          if (form.kind === 'short') {
            return Effect.fail(unknown(form.value, call, want));
          }
          return Effect.fail(form.kind === 'qualified' ? refNotFound(form.raw) : noDefaultBranch(repo));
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
      const known = decide(namespace, repo, form, call, want, refs, refs);
      if (known === ASK) {
        if (form.kind === 'short') {
          throw unknownShort(form.value, call);
        }
        if (form.kind === 'qualified') {
          throw createArtifactsError(`${call} cannot resolve "${form.raw}" without a request: read refs() first (useRefs), or pass a commit hash`, 400);
        }
        throw createArtifactsError(`${call} cannot look up the default branch without a request: read refs() first (useRefs), or pass the branch name`, 400);
      }
      if (known instanceof ArtifactsError) {
        throw known;
      }
      return known.ref ?? '';
    },
    readAt: (namespace, repo, ref, call, read) =>
      Effect.suspend(() => {
        const form = refForm(ref, call, 'name');
        const inWindow = refsInWindow(namespace, repo);
        const cached =
          form.kind === 'default'
            ? lookupDefault(inWindow)
            : form.kind === 'qualified'
              ? lookupQualified(inWindow, form.space, form.name)
              : null;
        if (cached === null) {
          return resolve(namespace, repo, ref, call, 'name').pipe(
            Effect.flatMap((resolved) =>
              read(resolved).pipe(
                Effect.catch((error) => {
                  if (!error.isNotFound || form.kind === 'default' || form.kind === 'qualified' || /^[0-9a-f]{40}$/i.test(resolved)) {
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
        return read(cached).pipe(
          Effect.catch((error) =>
            error.isNotFound
              ? listRefs(namespace, repo).pipe(
                  Effect.flatMap((refs) => {
                    const next = form.kind === 'qualified' ? lookupQualified(refs, form.space, form.name) : lookupDefault(refs);
                    if (next === null) {
                      return Effect.fail(form.kind === 'qualified' ? refNotFound(form.raw) : noDefaultBranch(repo));
                    }
                    return next === cached ? Effect.fail(error) : read(next);
                  })
                )
              : Effect.fail(error)
          )
        );
      }),
  };
}
