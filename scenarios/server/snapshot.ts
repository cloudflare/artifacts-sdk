import type { ArtifactsEffectClient } from '@cloudflare/artifacts/effect';

/** Build this after authorizing access and choosing a commit from history.
 * The view gets a single revision and bounded reads for its lifetime. */
export function readerAt(
  sdk: Pick<ArtifactsEffectClient, 'listFilePaths' | 'getFile'>,
  namespace: string,
  repo: string,
  commit: { readonly hash: string }
) {
  const ref = commit.hash;
  if (!/^[0-9a-f]{40}$/i.test(ref)) {throw new TypeError('Select a full commit hash from history');}
  return {
    ref,
    paths: () => sdk.listFilePaths(namespace, repo, { ref }, { maxEntries: 50_000 }),
    file: (path: string) => sdk.getFile(namespace, repo, { ref, path, maxBytes: 4 * 1024 * 1024 }),
  };
}
