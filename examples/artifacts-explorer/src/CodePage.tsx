import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { File } from '@pierre/diffs/react';
import type { FileTree as FileTreeModel } from '@pierre/trees';
import { useFileTreeSearch } from '@pierre/trees/react';
import { Button, ChartPalette, Collapsible, Empty, Input, LinkButton, Popover, Tabs } from '@cloudflare/kumo';
import {
  ArrowRightIcon,
  ClockCounterClockwiseIcon,
  CaretDownIcon,
  DownloadSimpleIcon,
  FileIcon,
  GitBranchIcon,
  GitCommitIcon,
  MagnifyingGlassIcon,
  SidebarSimpleIcon,
  XIcon,
} from '@phosphor-icons/react';
import type { ArtifactCodeSelection, ArtifactCommit, ArtifactRefs, ArtifactTreeNode } from '@cloudflare/artifacts';
import { useCodeSelection, useCommits, useFile, useFileTree, useLastChanges, useRefs, useRepo } from '@cloudflare/artifacts/react';
import type { CommitsState, UseAgentContextTrayResult } from '@cloudflare/artifacts/react';
import { ArtifactFileTree } from './ArtifactFileTree';
import { ConnectPushPanel } from './ConnectPushPanel';
import { downloadFile, formatRelative, subjectOf } from './lib';
import { MarkdownPreview } from './MarkdownPreview';
import { href, navigate } from './routes';
import type { Route } from './routes';
import { AgentContextPanel, AuthorLabel, pierreOptions, pierreStyle, QueryState, RefSelect, useSlashToSearch } from './shared';

/** A repo's file is untrusted: a bigger one shows an error instead of being read into the page. */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

type CodeRoute = Extract<Route, { page: 'code' }>;

function findFileNode(list: ReadonlyArray<ArtifactTreeNode>, target: string): ArtifactTreeNode | undefined {
  for (const node of list) {
    if (node.path === target && node.type !== 'tree') {return node;}
    const found = node.children ? findFileNode(node.children, target) : undefined;
    if (found) {return found;}
  }
  return undefined;
}

/** The requested path if it exists at this revision, else README.md, else the first file. */
function resolveActiveFile(nodes: ReadonlyArray<ArtifactTreeNode> | undefined, path: string | undefined) {
  if (!nodes || nodes.length === 0) {return undefined;}
  const match = path ? findFileNode(nodes, path) : undefined;
  return match ?? nodes.find((n) => n.name === 'README.md') ?? nodes.find((n) => n.type !== 'tree');
}

const LANGUAGES = new Map<string, string>([
  ['ts', 'TypeScript'],
  ['tsx', 'TypeScript'],
  ['js', 'JavaScript'],
  ['jsx', 'JavaScript'],
  ['mjs', 'JavaScript'],
  ['cjs', 'JavaScript'],
  ['py', 'Python'],
  ['rs', 'Rust'],
  ['go', 'Go'],
  ['sql', 'SQL'],
  ['css', 'CSS'],
  ['scss', 'CSS'],
  ['html', 'HTML'],
  ['md', 'Markdown'],
  ['mdx', 'Markdown'],
  ['json', 'JSON'],
  ['jsonc', 'JSON'],
  ['yaml', 'YAML'],
  ['yml', 'YAML'],
  ['toml', 'TOML'],
  ['sh', 'Shell'],
  ['bash', 'Shell'],
  ['svg', 'SVG'],
]);

function languageOf(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile') {return 'Dockerfile';}
  const dot = lower.lastIndexOf('.');
  return dot < 0 ? undefined : LANGUAGES.get(lower.slice(dot + 1));
}

/** Share of files per language, by file count: Artifacts reports no byte sizes in a tree. */
function languageStats(nodes: ReadonlyArray<ArtifactTreeNode> | undefined) {
  const counts = new Map<string, number>();
  let total = 0;
  const walk = (list: ReadonlyArray<ArtifactTreeNode>) => {
    for (const node of list) {
      if (node.type === 'tree') {
        walk(node.children ?? []);
      } else {
        const lang = languageOf(node.name);
        if (lang) {
          counts.set(lang, (counts.get(lang) ?? 0) + 1);
          total += 1;
        }
      }
    }
  };
  walk(nodes ?? []);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count], index) => ({ name, percent: (count / total) * 100, color: ChartPalette.categorical(index, false) }));
}

/** The REST log's largest page. The log sends no total, so one full page is the count, with "+" past it. */
const HISTORY_COUNT_LIMIT = 1000;

interface HistoryRowProps {
  namespace: string;
  repo: string;
  gitRef: string | undefined;
  latest: ArtifactCommit | undefined;
}

/** Latest commit and how many there are, above Languages. The hash opens that commit's diff; the count opens History. */
function HistoryRow({ namespace, repo, gitRef, latest }: HistoryRowProps) {
  const all = useCommits({ namespace, repo, ref: gitRef, limit: HISTORY_COUNT_LIMIT });
  if (!latest) {return null;}
  const count = all.data?.items.length;
  let label = 'Commits';
  if (count !== undefined) {
    label = `${count.toLocaleString()}${all.data?.hasMore ? '+' : ''} ${count === 1 && !all.data?.hasMore ? 'commit' : 'commits'}`;
  }
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-t border-kumo-hairline py-2 pr-2 pl-4 text-xs">
      <span className="min-w-0 truncate text-kumo-subtle">
        <a
          href={href({ page: 'commit', namespace, repo, hash: latest.hash })}
          title={subjectOf(latest.message)}
          className="rounded-sm font-mono transition-colors hover:text-kumo-link hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand"
        >
          {latest.hash.slice(0, 7)}
        </a>{' '}
        · {formatRelative(latest.committedAt)}
      </span>
      <LinkButton href={href({ page: 'history', namespace, repo, ref: gitRef })} variant="ghost" size="sm" icon={<ClockCounterClockwiseIcon />}>
        {label}
      </LinkButton>
    </div>
  );
}

function LanguagesPanel({ nodes }: { nodes: ReadonlyArray<ArtifactTreeNode> | undefined }) {
  const languages = useMemo(() => languageStats(nodes), [nodes]);
  if (languages.length === 0) {return null;}
  return (
    <Collapsible.Root defaultOpen className="shrink-0 border-t border-kumo-hairline bg-kumo-base">
      <Collapsible.Trigger className="group flex w-full cursor-pointer items-center justify-between px-4 py-2.5 text-left transition-colors hover:bg-kumo-tint">
        <span className="text-xs font-semibold text-kumo-default">Languages</span>
        <CaretDownIcon className="size-3.5 text-kumo-subtle transition-transform duration-150 group-data-[panel-open]:rotate-180 motion-reduce:transition-none" />
      </Collapsible.Trigger>
      <Collapsible.Panel className="px-4 pb-3.5">
        <div
          role="img"
          aria-label={`Languages: ${languages.map((l) => `${l.name} ${l.percent.toFixed(1)}%`).join(', ')}`}
          className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-kumo-recessed"
        >
          {languages.map((lang) => (
            <span
              key={lang.name}
              title={`${lang.name} ${lang.percent.toFixed(1)}%`}
              style={{ width: `${lang.percent}%`, backgroundColor: lang.color }}
              className="h-full min-w-[3px]"
            />
          ))}
        </div>
        <ul className="m-0 mt-2.5 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
          {languages.map((lang) => (
            <li key={lang.name} className="inline-flex items-center gap-1.5 text-xs">
              <span aria-hidden="true" style={{ backgroundColor: lang.color }} className="size-2 shrink-0 rounded-full" />
              <span className="font-medium text-kumo-default">{lang.name}</span>
              <span className="text-kumo-subtle tabular-nums">{lang.percent.toFixed(1)}%</span>
            </li>
          ))}
        </ul>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

/**
 * Branch select and file search in one row. Opening search shrinks the select
 * to a branch button and grows the search field; the branch button closes
 * search and opens the select.
 */
function BranchAndSearch({
  model,
  refs,
  value,
  onChange,
}: {
  model: FileTreeModel;
  refs: ArtifactRefs | undefined;
  value: string | undefined;
  onChange: (ref: string | undefined) => void;
}) {
  const { isOpen, value: query, open, close, setValue, focusNextMatch, focusPreviousMatch } = useFileTreeSearch(model);
  const inputRef = useRef<HTMLInputElement>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const openSearch = useCallback(() => open(''), [open]);
  useSlashToSearch(openSearch);

  useEffect(() => {
    if (isOpen) {inputRef.current?.focus();}
  }, [isOpen]);
  useEffect(() => () => {
    if (timer.current !== null) {window.clearTimeout(timer.current);}
  }, []);

  const closeSearch = () => {
    setValue('');
    close();
  };

  return (
    <div className="flex h-11 shrink-0 items-center gap-1.5 px-2.5">
      <div
        className={`-m-px shrink-0 overflow-hidden p-px transition-[width] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
          isOpen ? 'w-[28px]' : 'w-[calc(100%-30px)]'
        }`}
      >
        {isOpen ? (
          <Button
            variant="secondary"
            size="sm"
            shape="square"
            icon={<GitBranchIcon />}
            aria-label="Switch branch"
            title="Switch branch"
            onClick={() => {
              closeSearch();
              // Wait for the select to grow back before opening it.
              timer.current = window.setTimeout(() => setBranchOpen(true), 210);
            }}
          />
        ) : (
          <RefSelect refs={refs} value={value} onChange={onChange} open={branchOpen} onOpenChange={setBranchOpen} />
        )}
      </div>
      <div
        className={`flex h-6.5 shrink-0 items-center overflow-hidden rounded-md bg-kumo-base ring ring-kumo-line transition-[width,background-color] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
          isOpen ? 'w-[calc(100%-32px)] pr-0.5 pl-2 focus-within:ring-kumo-brand' : 'w-6.5 justify-center hover:bg-kumo-tint'
        }`}
      >
        <button
          type="button"
          aria-label={isOpen ? 'Focus file search' : 'Search files (/)'}
          title="Search files (/)"
          onClick={() => (isOpen ? inputRef.current?.focus() : openSearch())}
          className={`flex shrink-0 items-center justify-center rounded-md focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand text-kumo-default ${isOpen ? 'size-4 cursor-default text-kumo-subtle' : 'size-6.5 cursor-pointer'}`}
        >
          <MagnifyingGlassIcon className="size-3.5" />
        </button>
        <input
          ref={inputRef}
          type="text"
          value={query}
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
            isOpen ? 'ml-0.5 size-5 scale-100 opacity-100' : 'pointer-events-none w-0 scale-75 opacity-0'
          }`}
        >
          <XIcon className="size-3" />
        </button>
      </div>
    </div>
  );
}

/**
 * Box of the last selected line, gutter to end of code, read from the shadow
 * DOM that Pierre's <File> renders into. Falls back to the code pane.
 */
function selectedLineRect(container: HTMLElement | null, line: number): DOMRect {
  const root = container?.querySelector('diffs-container')?.shadowRoot;
  const gutter = root?.querySelector(`[data-column-number="${line}"]`)?.getBoundingClientRect();
  const code = root?.querySelector(`[data-line="${line}"]`)?.getBoundingClientRect();
  if (!gutter || !code) {return container?.getBoundingClientRect() ?? new DOMRect();}
  return new DOMRect(gutter.left, code.top, code.right - gutter.left, code.height);
}

/**
 * Asks what the agent should do with the selected lines. The input is a Kumo
 * Input (radius-lg); the popover's radius is that plus its padding, so the
 * two corners stay concentric.
 */
function SendToAgentPopover({
  selection,
  anchor,
  onSend,
  onDismiss,
}: {
  selection: ArtifactCodeSelection;
  anchor: { getBoundingClientRect: () => DOMRect };
  onSend: (selection: ArtifactCodeSelection, note: string) => void;
  onDismiss: () => void;
}) {
  const [note, setNote] = useState('');
  return (
    <Popover.Root open onOpenChange={(open) => !open && onDismiss()}>
      <Popover.Content
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={6}
        className="w-[28rem] rounded-[calc(var(--radius-lg)+0.375rem)] p-1.5"
      >
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            onSend(selection, note.trim());
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              aria-label={`Feedback on ${selection.citation}`}
              placeholder="What should the agent do here?"
              className="w-full"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              autoFocus
            />
          </div>
          <Button type="submit" variant="primary">
            Send to agent
            <ArrowRightIcon />
          </Button>
        </form>
      </Popover.Content>
    </Popover.Root>
  );
}

export function CodePage({
  route,
  log,
  dark,
  tray,
  notes,
  onSendToAgent,
}: {
  route: CodeRoute;
  log: CommitsState;
  dark: boolean;
  tray: UseAgentContextTrayResult;
  notes: ReadonlyMap<string, string>;
  onSendToAgent: (selection: ArtifactCodeSelection, note: string) => void;
}) {
  const { namespace, repo: name } = route;
  const repo = useRepo({ namespace, repo: name });
  const commit = log.data?.items[0];
  const tree = useFileTree({ namespace, repo: name, hash: commit?.treeHash, enabled: Boolean(commit) });
  const activeFile = useMemo(() => resolveActiveFile(tree.data, route.path), [tree.data, route.path]);
  const file = useFile({
    namespace,
    repo: name,
    ref: commit?.hash,
    path: activeFile?.path,
    blobHash: activeFile?.hash,
    maxBytes: PREVIEW_MAX_BYTES,
    enabled: Boolean(commit && activeFile),
  });
  const slash = activeFile?.path.lastIndexOf('/') ?? -1;
  const lastChanges = useLastChanges({
    namespace,
    repo: name,
    ref: commit?.hash,
    path: slash < 0 ? '' : (activeFile?.path.slice(0, slash) ?? ''),
    enabled: Boolean(commit && activeFile),
  });
  const lastChange = activeFile ? lastChanges.data?.entries[activeFile.name] : undefined;
  const [treeModel, setTreeModel] = useState<FileTreeModel | null>(null);
  const [preview, setPreview] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const refs = useRefs({ namespace, repo: name });
  const changeRef = (ref: string | undefined) => {
    selection.clear();
    navigate({ page: 'code', namespace, repo: name, ref, path: route.path });
  };
  const codeRef = useRef<HTMLDivElement>(null);
  // The popover opens once a drag ends, not while lines are still being picked.
  const [composing, setComposing] = useState(false);
  const onModelReady = useCallback((model: FileTreeModel | null) => setTreeModel(model), []);

  const selection = useCodeSelection({
    namespace,
    repo: name,
    revision: commit?.hash,
    path: activeFile?.path,
    contents: file.data?.file.contents,
  });

  const lowerPath = activeFile?.path.toLowerCase() ?? '';
  const isSvg = lowerPath.endsWith('.svg');
  const isMarkdown = lowerPath.endsWith('.md') || lowerPath.endsWith('.mdx');
  const canPreview = isSvg || isMarkdown;

  if (log.data && log.data.items.length === 0) {
    if (!route.ref && repo.data) {
      return (
        <div className="flex flex-1 items-start justify-center overflow-auto p-8">
          <ConnectPushPanel
            remote={repo.data.remote}
            namespace={namespace}
            repoName={name}
            defaultBranch={repo.data.default_branch}
          />
        </div>
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <Empty
          icon={route.ref ? <GitCommitIcon size={40} /> : <FileIcon size={40} />}
          title={route.ref ? `No revision named ${route.ref}` : 'This repository is empty'}
          description={route.ref ? 'Pick a branch or commit from the revision menu.' : undefined}
        />
      </div>
    );
  }

  return (
    <>
      <aside
        aria-hidden={!sidebarOpen}
        className={`hidden shrink-0 flex-col overflow-hidden bg-kumo-base transition-[width,border-color] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none md:flex ${
          sidebarOpen ? 'w-[272px] border-r border-kumo-hairline' : 'w-0 border-r-0 border-transparent'
        }`}
      >
        <div className="flex min-h-0 w-[272px] flex-1 flex-col">
          {treeModel ? (
            <BranchAndSearch model={treeModel} refs={refs.data} value={route.ref} onChange={changeRef} />
          ) : (
            <div className="flex h-11 shrink-0 items-center px-2.5">
              <RefSelect refs={refs.data} value={route.ref} onChange={changeRef} />
            </div>
          )}
          <div className="min-h-0 flex-1">
            {tree.data ? (
              <ArtifactFileTree
                nodes={tree.data}
                selectedPath={activeFile?.path ?? null}
                dark={dark}
                onSelectNode={(node) => {
                  selection.clear();
                  navigate({ page: 'code', namespace, repo: name, ref: route.ref, path: node.path });
                }}
                onModelReady={onModelReady}
              />
            ) : (
              <QueryState isLoading={tree.isLoading || log.isLoading} error={tree.error ?? log.error} />
            )}
          </div>
          <HistoryRow namespace={namespace} repo={name} gitRef={route.ref} latest={commit} />
          <LanguagesPanel nodes={tree.data} />
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-kumo-base">
        <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-kumo-hairline px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={<SidebarSimpleIcon />}
              className="hidden md:inline-flex"
              aria-label={sidebarOpen ? 'Hide file sidebar' : 'Show file sidebar'}
              title={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
              onClick={() => setSidebarOpen((open) => !open)}
            />
            <FilePath path={activeFile?.path} />
          </div>
          <div className="flex items-center gap-3">
            {file.data && (
              <span className="hidden text-xs text-kumo-subtle sm:inline">
                {file.data.isBinary ? formatSize(file.data.size) : `${file.data.lineCount.toLocaleString()} lines · ${formatSize(file.data.size)}`}
              </span>
            )}
            {canPreview && file.data && !file.data.isBinary && (
              <Tabs
                variant="segmented"
                size="sm"
                value={preview ? 'preview' : 'source'}
                onValueChange={(v) => setPreview(v === 'preview')}
                tabs={[
                  { value: 'preview', label: 'Preview' },
                  { value: 'source', label: 'Source' },
                ]}
              />
            )}
          </div>
        </div>

        {lastChange && (
          // The file's history, under the bar about the file. Indented to line up with the path.
          <a
            href={href({ page: 'commit', namespace, repo: name, hash: lastChange.hash })}
            title={lastChange.message}
            className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-kumo-hairline bg-kumo-base pr-3 pl-3 text-xs transition-colors hover:bg-kumo-tint focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset md:pl-12"
          >
            <span className="flex min-w-0 items-center gap-2">
              <AuthorLabel author={lastChange.author} size={16} />
              <span className="truncate text-kumo-subtle">{subjectOf(lastChange.message)}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2.5 text-kumo-subtle">
              <span className="font-mono">{lastChange.hash.slice(0, 7)}</span>
              {formatRelative(lastChange.committedAt)}
            </span>
          </a>
        )}

        <div ref={codeRef} className="min-h-0 flex-1 overflow-auto" style={pierreStyle(dark)}>
          {!file.data ? (
            <QueryState isLoading={file.isLoading || tree.isLoading || log.isLoading} error={file.error} />
          ) : file.data.isBinary ? (
            <div className="py-16">
              <Empty
                icon={<FileIcon size={40} />}
                title="Binary file"
                description={`${file.data.size.toLocaleString()} bytes. Download it to open it locally.`}
                contents={
                  <Button variant="primary" icon={<DownloadSimpleIcon />} onClick={() => file.data && downloadFile(file.data)}>
                    Download
                  </Button>
                }
              />
            </div>
          ) : isSvg && preview ? (
            <div className="flex items-center justify-center p-12">
              <img
                alt={file.data.path}
                src={`data:image/svg+xml;utf8,${encodeURIComponent(file.data.file.contents)}`}
              />
            </div>
          ) : isMarkdown && preview ? (
            <MarkdownPreview content={file.data.file.contents} dark={dark} />
          ) : (
            <File
              file={file.data.file}
              selectedLines={selection.range}
              disableWorkerPool
              options={{
                disableFileHeader: true,
                enableLineSelection: true,
                // `selectedLines` makes the selection controlled: Pierre paints a drag only
                // through these callbacks, so feed every step into the same state.
                onLineSelectionStart: (range) => {
                  setComposing(false);
                  selection.setRange(range);
                },
                onLineSelectionChange: (range) => selection.setRange(range),
                onLineSelected: (range) => {
                  selection.setRange(range);
                  setComposing(range !== null);
                },
                ...pierreOptions(dark),
              }}
            />
          )}
        </div>

        {composing && selection.selection && (
          <SendToAgentPopover
            key={selection.selection.citation}
            selection={selection.selection}
            anchor={{ getBoundingClientRect: () => selectedLineRect(codeRef.current, selection.selection?.endLine ?? 1) }}
            onSend={(picked, note) => {
              onSendToAgent(picked, note);
              setComposing(false);
              selection.clear();
            }}
            onDismiss={() => {
              setComposing(false);
              selection.clear();
            }}
          />
        )}

        <AgentContextPanel tray={tray} notes={notes} />
      </main>
    </>
  );
}

/** The open file's path as a breadcrumb: folders muted, the file name in full strength. */
function FilePath({ path }: { path: string | undefined }) {
  if (!path) {return <span className="text-xs text-kumo-subtle">Select a file</span>;}
  const parts = path.split('/');
  const file = parts.pop();
  return (
    <code title={path} className="min-w-0 truncate font-mono text-xs text-kumo-subtle">
      {parts.map((dir, i) => (
        <span key={i}>
          {dir}
          <span className="px-1.5 text-kumo-inactive">/</span>
        </span>
      ))}
      <span className="font-semibold text-kumo-default">{file}</span>
    </code>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {return `${bytes} B`;}
  if (bytes < 1024 * 1024) {return `${(bytes / 1024).toFixed(1)} KB`;}
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
