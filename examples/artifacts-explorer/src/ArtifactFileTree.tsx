import { forwardRef, useCallback, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ArtifactTreeNode } from '@cloudflare/artifacts';
import { ArtifactsFileIcon } from './components/kumo/artifacts/artifacts-file-icon';
import { ArtifactsFileLabel } from './components/kumo/artifacts/artifacts-shared';
import { findPaths } from './components/kumo/artifacts/artifacts-utils';
import { FileTree } from './components/kumo/artifacts/file-tree';
import type { FileTreeHandle } from './components/kumo/artifacts/file-tree';

/** Every file path in a tree, plus `dir/` for an empty directory. */
export function treePaths(nodes: ReadonlyArray<ArtifactTreeNode>, paths: Array<string> = []): Array<string> {
  for (const node of nodes) {
    if (node.type !== 'tree') {
      paths.push(node.path);
    } else if (node.children && node.children.length > 0) {
      treePaths(node.children, paths);
    } else {
      paths.push(node.path.endsWith('/') ? node.path : `${node.path}/`);
    }
  }
  return paths;
}

/** The sidebar's file filter: closed, or open with what the user typed. */
export function useTreeSearch() {
  const [state, setState] = useState({ isOpen: false, value: '' });
  const open = useCallback(() => setState({ isOpen: true, value: '' }), []);
  const close = useCallback(() => setState({ isOpen: false, value: '' }), []);
  const setValue = useCallback((value: string) => setState({ isOpen: true, value }), []);
  return { ...state, open, close, setValue };
}

export interface ArtifactFileTreeHandle {
  /** Moves focus from the filter into the tree, on the best match or the last one. */
  focusMatch: (which: 'first' | 'last') => void;
  /** The best match for the filter, for Enter. */
  bestMatch: () => string | undefined;
}

/**
 * The Kumo Artifacts block's FileTree. A filter mounts a second, fully open
 * tree of the matches and keeps the first one, so closing the filter restores
 * its folders, like the block's own sidebar.
 */
export const ArtifactFileTree = forwardRef<
  ArtifactFileTreeHandle,
  {
    paths: ReadonlyArray<string>;
    selectedPath: string | null;
    query?: string;
    onSelect: (path: string) => void;
    renderTrailing?: (path: string) => ReactNode;
    'aria-label'?: string;
  }
>(function ArtifactFileTree({ paths, selectedPath, query = '', onSelect, renderTrailing, 'aria-label': label }, ref) {
  const trimmed = query.trim();
  const matches = useMemo(() => (trimmed ? findPaths(paths, trimmed) : null), [paths, trimmed]);
  const tree = useRef<FileTreeHandle>(null);
  useImperativeHandle(
    ref,
    () => ({
      focusMatch: (which) => {
        const path = which === 'first' ? matches?.[0] : matches?.at(-1);
        if (path) {tree.current?.reveal(path);}
      },
      bestMatch: () => matches?.[0],
    }),
    [matches]
  );

  const shared = {
    selectedPath,
    onSelect,
    compactFolders: true,
    stickyFolders: true,
    defaultExpandAll: true,
    density: 'compact' as const,
    'aria-label': label,
    className: 'h-full min-h-0',
    renderIcon: ({ directory, path }: { directory: boolean; path: string }) =>
      directory ? undefined : <ArtifactsFileIcon path={path} className="size-4" />,
    renderTrailing: renderTrailing && (({ directory, path }: { directory: boolean; path: string }) => (directory ? null : renderTrailing(path))),
  };
  return (
    <>
      <div hidden={Boolean(matches)} className="h-full min-h-0">
        {/* A new revision remounts the tree, so its folders start open again. */}
        <FileTree key={paths.join('\n')} ref={matches ? undefined : tree} paths={paths} {...shared} />
      </div>
      {matches &&
        (matches.length > 0 ? (
          <FileTree
            key={trimmed}
            ref={tree}
            paths={matches}
            {...shared}
            renderLabel={({ directory, label: name }) => (directory ? undefined : <ArtifactsFileLabel name={name} query={trimmed} />)}
          />
        ) : (
          <p className="m-0 px-4 py-3 text-xs text-kumo-subtle">No files match.</p>
        ))}
    </>
  );
});
