import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FileTree as FileTreeModel, GitStatusEntry } from '@pierre/trees';
import { useFileTreeSearch } from '@pierre/trees/react';
import { Button, Link, Tabs } from '@cloudflare/kumo';
import { ArrowLeftIcon, FolderOpenIcon, MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import type { ArtifactCommit, ArtifactDiffFile } from '@cloudflare/artifacts';
import { useCommitDiff, useCompareBranches, useRefs } from '@cloudflare/artifacts/react';
import { ArtifactFileTree } from './ArtifactFileTree';
import { bodyOf, formatRelative, mapDiffStatusToGitStatus, pickOption, subjectOf } from './lib';
import type { DiffStyle } from './lib';
import { href, navigate } from './routes';
import type { Route } from './routes';
import { AuthorLabel, DiffFileList, QueryState, RefSelect, useSlashToSearch } from './shared';

type DiffRoute = Extract<Route, { page: 'commit' } | { page: 'compare' }>;

/** Sidebar title that gives way to a search field growing from the right. */
function SearchableTitle({ label, model, extra }: { label: string; model: FileTreeModel; extra?: ReactNode }) {
  const { isOpen, value, open, close, setValue, focusNextMatch, focusPreviousMatch } = useFileTreeSearch(model);
  const inputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => open(''), [open]);
  useSlashToSearch(openSearch);
  useEffect(() => {
    if (isOpen) {inputRef.current?.focus();}
  }, [isOpen]);
  const closeSearch = () => {
    setValue('');
    close();
  };
  return (
    <div className="relative flex h-10 shrink-0 items-center px-3">
      <div
        className={`flex items-center gap-1.5 pl-1 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${
          isOpen ? 'pointer-events-none -translate-x-1.5 opacity-0' : 'translate-x-0 opacity-100'
        }`}
      >
        <span className="text-[11px] font-semibold tracking-wider text-kumo-subtle uppercase">{label}</span>
        {extra}
      </div>
      <div className="pointer-events-none absolute inset-x-3 flex justify-end">
        <div
          className={`pointer-events-auto flex h-7 items-center overflow-hidden rounded-md transition-[width,background-color,box-shadow] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
            isOpen ? 'w-full bg-kumo-base pr-1 pl-2 shadow-xs ring-1 ring-kumo-line focus-within:ring-kumo-brand' : 'w-7 bg-transparent hover:bg-kumo-tint'
          }`}
        >
          <button
            type="button"
            aria-label={isOpen ? 'Focus file search' : 'Search files (/)'}
            title="Search files (/)"
            onClick={() => (isOpen ? inputRef.current?.focus() : openSearch())}
            className={`flex shrink-0 items-center justify-center rounded-md focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand text-kumo-subtle transition-colors hover:text-kumo-default ${isOpen ? 'size-4 cursor-default' : 'size-7 cursor-pointer'}`}
          >
            <MagnifyingGlassIcon className="size-3.5" />
          </button>
          <input
            ref={inputRef}
            type="text"
            value={value}
            tabIndex={isOpen ? 0 : -1}
            aria-label="Filter files"
            placeholder="Filter files..."
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                closeSearch();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                focusNextMatch();
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                focusPreviousMatch();
              }
            }}
            className={`min-w-0 bg-transparent text-xs text-kumo-default outline-none transition-opacity duration-150 placeholder:text-kumo-subtle motion-reduce:transition-none ${
              isOpen ? 'ml-1.5 flex-1 opacity-100' : 'pointer-events-none w-0 flex-none opacity-0'
            }`}
          />
          <button
            type="button"
            tabIndex={isOpen ? 0 : -1}
            aria-label="Cancel search"
            title="Cancel search"
            onClick={closeSearch}
            className={`flex shrink-0 items-center justify-center rounded focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand text-kumo-subtle transition-[opacity,transform,width] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default motion-reduce:transition-none ${
              isOpen ? 'ml-1 size-5 scale-100 opacity-100' : 'pointer-events-none w-0 scale-75 opacity-0'
            }`}
          >
            <XIcon className="size-3" />
          </button>
        </div>
      </div>
    </div>
  );
}

function ChangedFilesSidebar({
  files,
  omittedFiles,
  selected,
  onSelect,
  stats,
  commitCount,
  dark,
  isLoading,
  error,
}: {
  files: ReadonlyArray<ArtifactDiffFile>;
  omittedFiles: number;
  selected: string | undefined;
  onSelect: (path: string | undefined) => void;
  stats: { filesChanged: number; additions: number; deletions: number } | undefined;
  /** Commits on the compare branch since it left base; a single commit's page leaves it out. */
  commitCount?: number;
  dark: boolean;
  isLoading: boolean;
  error: Error | null;
}) {
  const [model, setModel] = useState<FileTreeModel | null>(null);
  const onModelReady = useCallback((m: FileTreeModel | null) => setModel(m), []);
  const paths = useMemo(() => files.map((f) => f.path), [files]);
  const gitStatus = useMemo<ReadonlyArray<GitStatusEntry>>(
    () => files.map((f) => ({ path: f.path, status: mapDiffStatusToGitStatus(f.status) })),
    [files]
  );
  const label = `Changed (${omittedFiles > 0 ? `${files.length}+${omittedFiles}` : files.length})`;
  const all = selected ? (
    <Button variant="ghost" size="xs" onClick={() => onSelect(undefined)}>
      All
    </Button>
  ) : undefined;
  return (
    <aside className="hidden w-[272px] shrink-0 flex-col border-r border-kumo-hairline bg-kumo-base md:flex">
      {model ? (
        <SearchableTitle label={label} model={model} extra={all} />
      ) : (
        <div className="flex h-10 shrink-0 items-center gap-1.5 px-4">
          <span className="text-[11px] font-semibold tracking-wider text-kumo-subtle uppercase">{label}</span>
          {all}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {isLoading || error ? (
          <QueryState isLoading={isLoading} error={error} />
        ) : (
          <ArtifactFileTree
            paths={paths}
            gitStatus={gitStatus}
            selectedPath={selected ?? null}
            dark={dark}
            onSelectPath={onSelect}
            onModelReady={onModelReady}
          />
        )}
      </div>
      {stats && (
        <footer className="flex items-center justify-between border-t border-kumo-hairline px-3 py-2 font-mono text-xs text-kumo-subtle tabular-nums">
          <span>
            {commitCount !== undefined && `${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} · `}
            {stats.filesChanged} files
          </span>
          <span className="flex gap-2">
            <span className="text-kumo-success">+{stats.additions}</span>
            <span className="text-kumo-danger">-{stats.deletions}</span>
          </span>
        </footer>
      )}
    </aside>
  );
}

function CommitSummary({ commit, parent, namespace, repo }: { commit: ArtifactCommit; parent: ArtifactCommit | null; namespace: string; repo: string }) {
  const body = bodyOf(commit.message);
  return (
    <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-kumo-hairline px-4 py-3">
      <div className="min-w-0">
        <h1 className="m-0 text-base font-semibold text-kumo-default">{subjectOf(commit.message)}</h1>
        {body && <p className="mt-1 mb-0 text-xs whitespace-pre-wrap text-kumo-subtle">{body}</p>}
        <p className="mt-2 mb-0 flex items-center gap-1 text-xs text-kumo-subtle">
          <AuthorLabel author={commit.author} size={20} />
          <span>committed {formatRelative(commit.committedAt)}</span>
        </p>
      </div>
      <div className="shrink-0 text-right font-mono text-xs text-kumo-subtle">
        {parent ? (
          <>
            parent{' '}
            <Link href={href({ page: 'commit', namespace, repo, hash: parent.hash })} variant="inline">
              {parent.hash.slice(0, 7)}
            </Link>{' '}
            ·{' '}
          </>
        ) : (
          'root commit · '
        )}
        {commit.hash.slice(0, 12)}
      </div>
    </div>
  );
}

export function DiffPage({ route, dark }: { route: DiffRoute; dark: boolean }) {
  const { namespace, repo } = route;
  const isCompare = route.page === 'compare';
  const [diffStyle, setDiffStyle] = useState<DiffStyle>('split');
  const refs = useRefs({ namespace, repo, enabled: isCompare });
  // Compare defaults to the first other branch against the default branch.
  const defaultBranch = refs.data?.defaultBranch ?? undefined;
  const base = isCompare ? (route.base ?? defaultBranch) : undefined;
  const head = isCompare ? (route.head ?? refs.data?.branches.find((b) => b.name !== base)?.name) : undefined;

  // Qualify branch names with `refs/heads/` so a same-named tag cannot shadow the branch.
  const branchRef = (name: string | undefined) =>
    name && refs.data?.branches.some((b) => b.name === name) ? `refs/heads/${name}` : name;

  const commitDiff = useCommitDiff({
    namespace,
    repo,
    hash: route.page === 'commit' ? route.hash : undefined,
    enabled: route.page === 'commit',
  });
  const compareDiff = useCompareBranches({
    namespace,
    repo,
    base: branchRef(base),
    head: branchRef(head),
    enabled: isCompare && Boolean(base && head) && base !== head,
  });
  const query = isCompare ? compareDiff : commitDiff;
  const files = useMemo(() => query.data?.files ?? [], [query.data]);
  const visible = route.file ? files.filter((f) => f.path === route.file) : files;
  const aheadBy = compareDiff.data?.commits.length;

  const selectFile = (file: string | undefined) =>
    navigate(route.page === 'commit' ? { ...route, file } : { ...route, base, head, file }, { replace: true });

  return (
    <>
      <ChangedFilesSidebar
        files={files}
        omittedFiles={query.data?.omittedFiles ?? 0}
        selected={route.file}
        onSelect={selectFile}
        stats={query.data?.stats}
        commitCount={aheadBy}
        dark={dark}
        isLoading={query.isLoading}
        error={query.error}
      />
      <main className="flex min-w-0 flex-1 flex-col bg-kumo-base">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-kumo-hairline bg-kumo-base px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            {route.page === 'compare' ? (
              // The branches stay editable here, so there is no way back to the Diffs tab's picker.
              <>
                <div className="w-44">
                  <RefSelect
                    refs={refs.data}
                    value={base}
                    onChange={(v) => navigate({ page: 'compare', namespace, repo, base: v, head })}
                    label={(n) => `base: ${n}`}
                    aria-label="Base branch"
                  />
                </div>
                <ArrowLeftIcon aria-hidden className="size-3.5 shrink-0 text-kumo-subtle" />
                <div className="w-72">
                  <RefSelect
                    refs={refs.data}
                    value={head}
                    onChange={(v) => navigate({ page: 'compare', namespace, repo, base, head: v })}
                    label={(n) => `compare: ${n}`}
                    aria-label="Compare branch"
                  />
                </div>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" icon={<ArrowLeftIcon />} onClick={() => navigate({ page: 'history', namespace, repo })}>
                  History
                </Button>
                <span className="truncate font-mono text-xs font-medium text-kumo-default">{route.hash.slice(0, 7)}</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {route.page === 'commit' && (
              <Button
                size="sm"
                variant="secondary"
                icon={<FolderOpenIcon />}
                onClick={() => navigate({ page: 'code', namespace, repo, ref: route.hash })}
              >
                Browse files
              </Button>
            )}
            <Tabs
              variant="segmented"
              size="sm"
              value={diffStyle}
              onValueChange={(v) => setDiffStyle(pickOption(['split', 'unified'], v, 'split'))}
              tabs={[
                { value: 'split', label: 'Split' },
                { value: 'unified', label: 'Unified' },
              ]}
            />
          </div>
        </div>
        {route.page === 'commit' && commitDiff.data && (
          <CommitSummary commit={commitDiff.data.commit} parent={commitDiff.data.parent} namespace={namespace} repo={repo} />
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {isCompare && base && base === head ? (
            <p className="p-6 text-sm text-kumo-subtle">Pick two different branches to compare.</p>
          ) : !query.data ? (
            <QueryState isLoading={query.isLoading || refs.isLoading} error={query.error ?? refs.error} />
          ) : (
            <DiffFileList files={visible} omittedFiles={route.file ? 0 : query.data.omittedFiles} dark={dark} diffStyle={diffStyle} />
          )}
        </div>
      </main>
    </>
  );
}
