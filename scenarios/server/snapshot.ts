import { Effect } from 'effect';
import type { ArtifactsEffectClient } from '@cloudflare/artifacts/effect';

/** Authorize first. Only the host chooses a revision and the read limits. */
export function readerAt(
  sdk: Pick<ArtifactsEffectClient, 'snapshot'>,
  namespace: string,
  repo: string,
  commit: { readonly hash: string }
) {
  if (!/^[0-9a-f]{40}$/i.test(commit.hash)) {throw new TypeError('Select a full commit hash from history');}
  return sdk.snapshot(namespace, repo, commit.hash).pipe(Effect.map((view) => ({
    ref: view.hash,
    paths: () => view.listFilePaths({ maxEntries: 50_000 }),
    file: (path: string) => view.getFile(path, { maxBytes: 4 * 1024 * 1024 }),
  })));
}
