import { createArtifactsError } from './errors.js';
import type { ArtifactsError } from './errors.js';

/** Shared allowed-key lists for read/query options, used by both the engine and React hooks. */
export const LIST_NAMESPACES_KEYS = ['limit', 'cursor'] as const;
export const LIST_REPOS_KEYS = ['limit', 'cursor', 'search', 'sort', 'direction'] as const;
export const LIST_REPOS_ACROSS_KEYS = [...LIST_REPOS_KEYS, 'maxNamespaces'] as const;
export const LIST_COMMITS_KEYS = ['ref', 'limit', 'offset'] as const;
export const LIST_TOKENS_KEYS = ['state', 'page', 'perPage'] as const;
export const GET_FILE_KEYS = ['ref', 'path', 'blobHash', 'maxBytes'] as const;
export const TREE_REF_KEYS = ['ref', 'path'] as const;
export const FILE_TREE_KEYS = ['maxDepth', 'maxEntries', 'maxTreeReads'] as const;
export const DIFF_KEYS = ['maxFiles', 'maxBlobBytes', 'maxTotalBytes', 'maxTreeReads', 'maxChangedPaths'] as const;
export const DEFAULT_DIFF_MAX_CHANGED_PATHS = 20_000;
/**
 * A diff option for the commit loader alone: past `maxTreeReads` or
 * `maxChangedPaths` the walk stops and lists the files it found, with
 * `truncated`, instead of failing with 413. `omittedFiles` is then 0 when
 * a folder was left unread, so the count is not known. A symbol, so no
 * public option list or hook takes it, and it survives the client's
 * `{ signal, ...limits }`.
 */
export const DIFF_LIST_FOUND_PAST_WALK_CAPS = Symbol('listFoundPastWalkCaps');
export type InternalDiffOptions = { [DIFF_LIST_FOUND_PAST_WALK_CAPS]?: true };
export const COMPARE_BRANCHES_KEYS = [...DIFF_KEYS, 'maxCommits'] as const;
export const LAST_CHANGES_KEYS = ['maxCommits', 'maxTreeReads'] as const;

/** Old names whose new name is not just the same words in camelCase. */
const RENAMED = new Map([
  ['ttl', 'ttlSeconds'],
  ['maxTokenTtl', 'maxTokenTtlSeconds'],
]);

function squash(key: string): string {
  return key.toLowerCase().replaceAll(/[_-]/g, '');
}

/**
 * Why `value` has a key `allowed` does not list, or `null`. An unknown key is
 * ignored by the code that reads the options, so an old snake_case name
 * (`read_only`) or `ttl` would quietly make a writable repo or a 1-hour token.
 * Keys set to `undefined` pass: they change nothing.
 */
function unknownOptionReason(
  what: string,
  value: unknown,
  allowed: ReadonlyArray<string>,
  { dataObject = false }: { dataObject?: boolean } = {}
): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  for (const [key, option] of Object.entries(value)) {
    if (option === undefined || allowed.includes(key)) {
      continue;
    }
    const renamed = RENAMED.get(key) ?? allowed.find((name) => squash(name) === squash(key));
    if (renamed && allowed.includes(renamed)) {
      return `${what}: \`${key}\` is now \`${renamed}\``;
    }
    if (dataObject) {
      continue;
    }
    return `${what}: unknown option \`${key}\` (it takes ${allowed.map((name) => `\`${name}\``).join(', ')})`;
  }
  return null;
}

/**
 * `unknownOptionReason` as a 400, or `null`. With `dataObject` (an object the
 * app owns, such as a template with its own `id` and `name`), only an old name
 * of an allowed key fails; other keys are ignored.
 */
export function unknownOptionError(
  what: string,
  value: unknown,
  allowed: ReadonlyArray<string>,
  options?: { dataObject?: boolean }
): ArtifactsError | null {
  const reason = unknownOptionReason(what, value, allowed, options);
  return reason ? createArtifactsError(reason, 400) : null;
}

/** For options read once at setup (a client or handler): throws a `TypeError`. */
export function assertKnownOptions(what: string, value: unknown, allowed: ReadonlyArray<string>): void {
  const reason = unknownOptionReason(what, value, allowed);
  if (reason) {
    throw new TypeError(reason);
  }
}
