import type { ArtifactRefs } from './types.js';

export { HASH_RE as FULL_HASH_RE } from './routes.js';
export const QUALIFIED_REF_RE = /^refs\/(heads|tags)\/(.+)$/;

/** Only the caller decides whether this advertisement is fresh enough.
 * HEAD selects a branch, qualified names keep their space, and short
 * names prefer tags as git does. */
export function advertisedTip(refs: ArtifactRefs | undefined, ref: string): string | null {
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
