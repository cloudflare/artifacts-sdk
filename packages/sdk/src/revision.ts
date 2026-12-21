import type { ArtifactRefs } from './types.js';
import { ArtifactsRefNotFoundError } from './errors.js';
import type { ArtifactsError } from './errors.js';
import { HASH_RE as FULL_HASH_RE } from './routes.js';

export { FULL_HASH_RE };
export const QUALIFIED_REF_RE = /^refs\/(heads|tags)\/(.+)$/;

type RevisionPlan =
  | { policy: 'pinned'; hash: string }
  | { policy: 'cached'; hash: string }
  | { policy: 'fresh'; source: 'refs'; ref: string }
  | { policy: 'fresh'; source: 'log'; ref: string | undefined };

/**
 * A full hash never falls back to a name. The caller supplies only refs it
 * still trusts. A fresh lookup passes none. Git log understands HEAD by
 * omission, while file and tree reads need its advertised branch tip.
 */
export function planRevision(ref: string | undefined): Exclude<RevisionPlan, { policy: 'cached' }>;
export function planRevision(ref: string | undefined, cached: ArtifactRefs | undefined, target: 'log' | 'read'): RevisionPlan;
export function planRevision(
  ref: string | undefined,
  cached?: ArtifactRefs,
  target: 'log' | 'read' = 'log'
): RevisionPlan {
  if (ref && FULL_HASH_RE.test(ref)) {return { policy: 'pinned', hash: ref.toLowerCase() };}
  const head = !ref || ref === 'HEAD';
  if ((head && target === 'read') || (ref && QUALIFIED_REF_RE.test(ref))) {
    const name = ref || 'HEAD';
    const hash = advertisedTip(cached, name);
    return hash ? { policy: 'cached', hash } : { policy: 'fresh', source: 'refs', ref: name };
  }
  return { policy: 'fresh', source: 'log', ref: head ? undefined : ref };
}

/** After a failed lookup only a genuinely empty repository has no tip. */
export function checkedTip(
  refs: ArtifactRefs, repo: string, ref: string, cause?: ArtifactsError
): string | null | ArtifactsRefNotFoundError {
  if (refs.defaultBranch === null && !refs.branches.length && !refs.tags.length) {return null;}
  const found = FULL_HASH_RE.test(ref) ? null : advertisedTip(refs, ref);
  return found ?? new ArtifactsRefNotFoundError(`Ref "${ref || 'HEAD'}" not found in repo "${repo}"`, cause?.errors, cause?.retryAfterSeconds);
}

/** Only the caller decides whether this advertisement is fresh enough.
 * HEAD selects a branch, qualified names keep their space, and short
 * names prefer tags as git does. */
function advertisedTip(refs: ArtifactRefs | undefined, ref: string): string | null {
  if (!refs) {return null;}
  if (!ref || ref === 'HEAD') {
    return refs.defaultBranch ? lookupQualified(refs, 'heads', refs.defaultBranch) : null;
  }
  const full = QUALIFIED_REF_RE.exec(ref);
  if (full?.[2]) {return lookupQualified(refs, full[1] === 'heads' ? 'heads' : 'tags', full[2]);}
  return lookupQualified(refs, 'tags', ref) ?? lookupQualified(refs, 'heads', ref);
}

function lookupQualified(refs: ArtifactRefs, space: 'heads' | 'tags', name: string): string | null {
  const entry = (space === 'heads' ? refs.branches : refs.tags).find((ref) => ref.name === name);
  return entry ? entry.hash.toLowerCase() : null;
}
