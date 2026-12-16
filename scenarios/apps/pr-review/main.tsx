import { useEffect, useMemo, useState } from 'react';
import { MultiFileDiff } from '@pierre/diffs/react';
import { Badge, Button, Surface, Text } from '@cloudflare/kumo';
import type { ArtifactDiffFile, DiffFileStatus } from '@cloudflare/artifacts';
import { ArtifactsProvider, useCompareBranches, useRefs } from '@cloudflare/artifacts/react';
import { createScenarioClient } from '../../shared/client';
import { mount } from '../../shared/mount';
import { QueryGate } from '../../shared/QueryGate';
import { PIERRE_STYLE_LIGHT, PIERRE_THEME, PIERRE_UNSAFE_CSS_LIGHT } from '../../shared/pierreTheme';

const NAMESPACE = 'tenant-a';
const PARAMS = new URLSearchParams(location.search);
const REPO = PARAMS.get('repo') ?? 'monorepo';
const HEAD_REF = PARAMS.get('head') ?? 'refactor';
const STATUSES: ReadonlyArray<DiffFileStatus> = ['added', 'modified', 'deleted', 'renamed'];

function countByStatus(files: ReadonlyArray<ArtifactDiffFile>) {
  return Object.fromEntries(STATUSES.map((s) => [s, files.filter((f) => f.status === s).length]));
}

function FileRow({
  file,
  active,
  viewed,
  onOpen,
  onToggleViewed,
}: {
  file: ArtifactDiffFile;
  active: boolean;
  viewed: boolean;
  onOpen: () => void;
  onToggleViewed: () => void;
}) {
  return (
    <li className={`flex items-center gap-2 rounded px-2 py-1 text-xs ${active ? 'bg-kumo-tint' : ''}`}>
      <input type="checkbox" aria-label={`Viewed ${file.path}`} checked={viewed} onChange={onToggleViewed} />
      <button type="button" className="min-w-0 flex-1 truncate text-left font-mono" onClick={onOpen}>
        {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      </button>
      <Badge variant="outline">{file.status}</Badge>
    </li>
  );
}

function Review() {
  const refs = useRefs({ namespace: NAMESPACE, repo: REPO });
  const base = PARAMS.get('base') ?? refs.data?.defaultBranch ?? undefined;
  // A pull request: diff from the merge base, not from the base tip.
  const compare = useCompareBranches({ namespace: NAMESPACE, repo: REPO, base, head: HEAD_REF, enabled: Boolean(base) });
  const [startedAt] = useState(() => performance.now());
  const [readyMs, setReadyMs] = useState<number | null>(null);
  const [filter, setFilter] = useState<DiffFileStatus | 'all'>('all');
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const [openPath, setOpenPath] = useState<string | null>(null);

  const files = useMemo(() => compare.data?.files ?? [], [compare.data]);
  const counts = useMemo(() => countByStatus(files), [files]);
  const visible = filter === 'all' ? files : files.filter((f) => f.status === filter);
  const openFile = files.find((f) => f.path === openPath) ?? visible[0];

  useEffect(() => {
    if (compare.data && readyMs === null) {
      setReadyMs(Math.round(performance.now() - startedAt));
    }
  }, [compare.data, readyMs, startedAt]);

  return (
    <div className="flex min-h-screen flex-col gap-3 p-4">
      <header className="flex flex-wrap items-center gap-3">
        <Text variant="heading3" as="h1">
          Review {REPO}: {HEAD_REF} into {base ?? '…'}
        </Text>
        {compare.data && (
          <>
            <span data-testid="commits" className="text-sm">
              {compare.data.commits.length} {compare.data.commits.length === 1 ? 'commit' : 'commits'}
            </span>
            <span data-testid="stats" className="text-sm">
              {compare.data.stats.filesChanged} files, +{compare.data.stats.additions} -{compare.data.stats.deletions}
            </span>
            <span data-testid="progress" className="text-sm text-kumo-subtle">
              {viewed.size}/{files.length} viewed
            </span>
            <span data-testid="ready-ms" className="text-xs text-kumo-subtle">
              {readyMs ?? ''}
            </span>
          </>
        )}
      </header>
      <QueryGate query={compare}>
        <div className="flex flex-wrap gap-2">
          {(['all', ...STATUSES] as const).map((s) => (
            <Button
              key={s}
              size="sm"
              variant={filter === s ? 'primary' : 'secondary'}
              onClick={() => setFilter(s)}
            >
              {s === 'all' ? `All (${files.length})` : `${s} (${counts[s] ?? 0})`}
            </Button>
          ))}
        </div>
        <div className="grid grid-cols-[360px_1fr] gap-3">
          <Surface className="max-h-[80vh] overflow-auto rounded-lg border border-kumo-hairline bg-kumo-base p-2">
            <ul className="m-0 flex list-none flex-col p-0" aria-label="Changed files">
              {visible.map((file) => (
                <FileRow
                  key={file.path}
                  file={file}
                  active={file.path === openFile?.path}
                  viewed={viewed.has(file.path)}
                  onOpen={() => setOpenPath(file.path)}
                  onToggleViewed={() =>
                    setViewed((prev) => {
                      const next = new Set(prev);
                      if (!next.delete(file.path)) {
                        next.add(file.path);
                      }
                      return next;
                    })
                  }
                />
              ))}
            </ul>
          </Surface>
          <Surface
            className="min-w-0 overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base"
            style={PIERRE_STYLE_LIGHT}
          >
            {openFile && (
              <div data-testid="open-diff" data-path={openFile.path}>
                <div className="border-b border-kumo-hairline px-3 py-2 font-mono text-xs">
                  {openFile.oldPath ? `${openFile.oldPath} → ${openFile.path}` : openFile.path}
                </div>
                {openFile.kind === 'binary' ? (
                  <div className="p-4 text-sm">Binary file changed.</div>
                ) : openFile.kind === 'too_large' ? (
                  <div className="p-4 text-sm">File too large to show here.</div>
                ) : (
                  <MultiFileDiff
                    oldFile={openFile.oldFile}
                    newFile={openFile.newFile}
                    disableWorkerPool
                    options={{
                      diffStyle: 'unified',
                      theme: PIERRE_THEME,
                      themeType: 'light',
                      unsafeCSS: PIERRE_UNSAFE_CSS_LIGHT,
                    }}
                  />
                )}
              </div>
            )}
          </Surface>
        </div>
      </QueryGate>
    </div>
  );
}

mount(
  <ArtifactsProvider client={createScenarioClient('alice')}>
    <Review />
  </ArtifactsProvider>
);
