# Build a diff view

Show one commit, or a pull-request style branch compare. The Kumo Artifacts
block draws them for you; the data itself is plain unified patches, so any
diff renderer can use it.

## Before you begin

- The [quickstart](../quickstart.md) running.
- The Kumo Artifacts block, installed with `npx kumo add Artifacts` into
  `src/components/kumo/artifacts/`. See
  [Use with the Kumo Artifacts block](kumo-block.md).

## 1. In the full browser

`<Artifacts {...useArtifactsLoaders()} />` already shows diffs: open a commit
in its history to see what it changed, or use its Compare tab to compare two
branches. It reads them through the `commitDiff` and `compare` loaders
([step 6](#6-from-the-loaders)), so there is nothing else to set up.

## 2. Pick what to diff

| You want | Hook | Compares |
|---|---|---|
| One commit | `useCommitDiff({ repo, hash })` | the commit against its first parent |
| A pull request | `useCompareBranches({ repo, base, head })` | the merge base against `head`, plus the commits only on `head` |
| Two exact commits | `useCompareCommits({ repo, base, head })` (commit hashes) | tree against tree |

For a pull request, use `useCompareBranches`. Comparing the two branch tips
with `useCompareCommits` shows every later commit on the base branch as
reverted on the head branch.

`base` and `head` take branch names, tags or commit hashes (`HEAD` means the
real default branch). Get them from `useRefs`, never from
`repo.default_branch` (it may not match the repo's git `HEAD`; see
[artifacts-api.md](../artifacts-api.md)).

## 3. Show the diff on your own page

The installed block's `artifacts-diff.tsx` exports `ArtifactsDiffList`: every
changed file with its `+` / `−` counts, totals, a Unified / Split switch, and
Collapse all / Expand all. It works outside `<Artifacts>`, so pass it the
`files` of a diff hook or loader as they are:

```tsx
import { useCompareBranches, useRefs } from '@cloudflare/artifacts/react';
import { ArtifactsDiffList } from './components/kumo/artifacts/artifacts-diff';

function PullRequest({ head }: { head: string }) {
  const refs = useRefs({ namespace: 'acme-agents', repo: 'agent-checkout-app' });
  // Pass 'HEAD' (or `refs/heads/${refs.data.defaultBranch}`) rather than a plain name,
  // so a same-named tag cannot shadow the default branch.
  const base = refs.data?.defaultBranch ? 'HEAD' : undefined;
  // Waits for the refs: without `enabled`, a missing `base` is a 400 error.
  const pr = useCompareBranches({ namespace: 'acme-agents', repo: 'agent-checkout-app', base, head, enabled: Boolean(base) });
  if (refs.error) return <p>{refs.error.message}</p>;
  // An empty repo has no default branch, so there is nothing to compare.
  if (refs.data && !base) return <p>This repository has no commits yet.</p>;
  if (!pr.data) return <p>{pr.error?.message ?? 'Loading…'}</p>;

  return (
    <>
      <p>{pr.data.commits.length} commits</p>
      <ArtifactsDiffList
        files={pr.data.files}
        stats={pr.data.stats}
        truncated={pr.data.truncated}
        omittedFiles={pr.data.omittedFiles}
      />
    </>
  );
}
```

For one file, the same file exports `ArtifactsDiff`. Binary and too-large
files show a short note instead of lines.

Each file also has `status` (`added | modified | deleted | renamed`, renames
found by equal blob hashes). File names in the patch headers are quoted the
way git quotes them (`"a/new\nline.txt"`) when they hold a quote, backslash or
control character, so a crafted name cannot add header or hunk lines.

`file.approximate` is true when the changed part of a file, from its first to
its last changed line, spans more than 2,500 lines across both sides. Matching
lines there would cost too much CPU, so the `patch` shows the whole span as
deleted and added, and `additions` / `deletions` count the unchanged lines in
it too. Editing the first and last line of a 1,300-line file gives
+1,300 −1,300. The block marks such a file Approximate and says why.

## 4. With any renderer

The diff data is not tied to the block. Each file with `kind: 'text'` has:

- `patch`: a standard unified diff with git-style headers (`diff --git`,
  `---` / `+++`, `@@` hunks).
- `oldFile` and `newFile`: each side in full, as a File-like object with
  `name` and `contents` (and an optional `cacheKey` for caching).

So you can pass `patch` to any library that reads unified diffs, or the two
`contents` to one that diffs two texts itself. `binary` and `too_large` files
have no contents and a header-only `patch`. Label approximate counts:

```tsx
import type { ArtifactDiffFile } from '@cloudflare/artifacts';

function FileStats({ file }: { file: ArtifactDiffFile }) {
  return (
    <span>
      {file.approximate ? '≈ ' : ''}+{file.additions} −{file.deletions}
    </span>
  );
}
```

## 5. Set the limits

A diff reads every changed blob, so the SDK caps it. Pass any of these to the
diff hooks and methods:

| Option | Default | Past the limit |
|---|---|---|
| `maxFiles` | 300 | later files are left out: `truncated: true`, `omittedFiles: N` |
| `maxBlobBytes` | 512 KiB | that file is `kind: 'too_large'`, with no contents |
| `maxTotalBytes` | 8 MiB of files shown | a file that doesn't fit in what is left is `too_large`, and so is every later one; a file over `maxBlobBytes` uses none of it |
| `maxTreeReads` | 2,000 | 413 error: finding the changed files needs more tree reads |
| `maxChangedPaths` | 20,000 changed files found | 413 error, before `maxFiles` picks the files to show |
| `maxCommits` (`compareBranches` only) | 1,000 commits read, merge parents included | 422 error naming `maxCommits`: the walk ran out before it could be sure of the merge base |

Artifacts has no size on tree entries, so the SDK starts to fetch a blob before
it knows the size. It stops reading at `maxBlobBytes`, or at what is left of
`maxTotalBytes` (on a binding, proxy or REST transport, which stream). A file
it shows counts its size toward `maxTotalBytes`. A file over `maxBlobBytes`
counts nothing, so a few big assets early in the path order don't make every
later small file `too_large`; once what those files downloaded (both sides)
adds up to `maxTotalBytes` as well, the rest of the files are `too_large` unread, so a
diff downloads at most about twice `maxTotalBytes`. A file cut off by what is
left of `maxTotalBytes` spends the rest. Blobs are read in path order, `concurrency` at
a time while the budget has room for each to reach `maxBlobBytes`, and one at
a time once it is tight, so every small file that fits is shown and the result
does not depend on which request finishes first.
Blobs over `maxBlobBytes` are not kept in the cache.

`repo.fileTree(treeHash, { maxDepth, maxEntries, maxTreeReads })` has the same
kind of cap: at most 50,000 nodes and 1,000 folder reads by default, else a
413, with at most `concurrency` reads in flight. It reads every folder up
front; a file browser on a big repo should read one folder at a time with
`useTree` as the user opens it. `lastChanges` stops at
`maxTreeReads` (1,000) as well as `maxCommits`, and leaves what it did not
reach in `pending`. A `maxCommits` of 0 is a 400, a budget too small to read
even the tip's folder a 413, an unknown ref or a folder missing at the tip a
404, and a file path a 400, so an empty `entries` always means an empty
answer, never a bad input.

## 6. From the loaders

`createArtifactsLoaders` and `useArtifactsLoaders` have the same diffs as
loaders, for the Kumo Artifacts block or your own UI:

| Loader | Client call | Result |
|---|---|---|
| `commitDiff({ namespace, repo, hash })` | `getCommitDiff` | `ArtifactCommitDiff` |
| `compare({ namespace, repo, base, head })` | `compareBranches` | `ArtifactLoadedCompare` with `mergeBase`, `baseTip` and `commits` |
| `compare({ namespace, repo, base, head, mode: 'commit' })` | `compareCommits` | `ArtifactLoadedCompare` without them |

`compare` reads `base` and `head` again on every call (branches, tags, commit
hashes, `''` for the default branch), so a pushed branch shows its new tip;
one the repo does not have rejects with `ArtifactsRefNotFoundError`. Set the
limits once, for both loaders, with `diff`:

```ts
import { createArtifactsClient, createArtifactsLoaders } from '@cloudflare/artifacts';

const diffLoaders = createArtifactsLoaders(createArtifactsClient(), {
  namespace: 'acme-agents',
  diff: { maxFiles: 100, maxTotalBytes: 2 * 1024 * 1024, maxCommits: 200 },
});
const commit = await diffLoaders.commitDiff({ namespace: '', repo: 'agent-checkout-app', hash: '0123456789abcdef0123456789abcdef01234567' });
const shown = commit.files.filter((file) => file.kind === 'text').length;
```

`maxCommits` applies to the branch compare only. `useArtifactsLoaders()` uses
the defaults.

## What's next

- [Use the Effect client](effect-client.md)
- `useLastChanges({ repo, ref, path })` for a "last commit" column in a file list
