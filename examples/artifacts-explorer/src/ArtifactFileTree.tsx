import { useEffect, useMemo, useRef } from 'react';
import type { FileTree as FileTreeModel, GitStatusEntry } from '@pierre/trees';
import { FileTree as PierreFileTree, useFileTree as usePierreFileTree } from '@pierre/trees/react';
import type { ArtifactTreeNode } from '@cloudflare/artifacts';
import { PIERRE_TREE_STYLE_DARK, PIERRE_TREE_STYLE_LIGHT, TREE_UNSAFE_CSS } from './pierreTheme';

// Phosphor `CaretDown` (regular weight, 256x256) so folder chevrons match the rest of the UI.
const PHOSPHOR_CHEVRON_SPRITE =
  '<svg xmlns="http://www.w3.org/2000/svg" style="display:none"><symbol id="phosphor-caret-down" viewBox="0 0 256 256"><path fill="currentColor" d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z"/></symbol></svg>';

const TREE_ICONS = {
  set: 'standard' as const,
  colored: true,
  spriteSheet: PHOSPHOR_CHEVRON_SPRITE,
  remap: {
    'file-tree-icon-chevron': {
      name: 'phosphor-caret-down',
      width: 12,
      height: 12,
      viewBox: '0 0 256 256',
    },
  },
};

function collectTreeEntries(
  nodes: ReadonlyArray<ArtifactTreeNode>,
  paths: Array<string>,
  fileMap: Map<string, ArtifactTreeNode>
) {
  for (const node of nodes) {
    if (node.type === 'tree') {
      if (node.children && node.children.length > 0) {
        collectTreeEntries(node.children, paths, fileMap);
      } else {
        paths.push(node.path.endsWith('/') ? node.path : `${node.path}/`);
      }
    } else {
      paths.push(node.path);
      fileMap.set(node.path, node);
    }
  }
}

export function ArtifactFileTree({
  nodes,
  paths: explicitPaths,
  gitStatus,
  selectedPath,
  dark,
  onSelectPath,
  onSelectNode,
  onModelReady,
}: {
  nodes?: ReadonlyArray<ArtifactTreeNode>;
  paths?: ReadonlyArray<string>;
  gitStatus?: ReadonlyArray<GitStatusEntry>;
  selectedPath: string | null;
  dark: boolean;
  onSelectPath?: (path: string) => void;
  onSelectNode?: (node: ArtifactTreeNode) => void;
  onModelReady?: (model: FileTreeModel | null) => void;
}) {
  const { paths, fileMap } = useMemo(() => {
    if (explicitPaths) {
      return { paths: [...explicitPaths], fileMap: new Map<string, ArtifactTreeNode>() };
    }
    const nextPaths: Array<string> = [];
    const nextFileMap = new Map<string, ArtifactTreeNode>();
    collectTreeEntries(nodes ?? [], nextPaths, nextFileMap);
    return { paths: nextPaths, fileMap: nextFileMap };
  }, [explicitPaths, nodes]);

  const fileMapRef = useRef(fileMap);
  const onSelectNodeRef = useRef(onSelectNode);
  const onSelectPathRef = useRef(onSelectPath);
  const selectedPathRef = useRef(selectedPath);

  useEffect(() => {
    fileMapRef.current = fileMap;
    onSelectNodeRef.current = onSelectNode;
    onSelectPathRef.current = onSelectPath;
    selectedPathRef.current = selectedPath;
  }, [fileMap, onSelectNode, onSelectPath, selectedPath]);

  const { model } = usePierreFileTree({
    paths,
    gitStatus,
    initialExpansion: 'open',
    initialSelectedPaths: selectedPath ? [selectedPath] : undefined,
    flattenEmptyDirectories: true,
    stickyFolders: true,
    itemHeight: 24,
    search: true,
    icons: TREE_ICONS,
    unsafeCSS: TREE_UNSAFE_CSS,
    onSelectionChange(selectedPaths) {
      // The last path is the one just clicked; earlier ones are leftovers from a multi-select.
      const next = selectedPaths.at(-1);
      // Ignore the echo of syncing selection from `selectedPath` below.
      if (!next || next === selectedPathRef.current) {
        return;
      }
      if (onSelectPathRef.current) {
        onSelectPathRef.current(next);
        return;
      }
      const node = fileMapRef.current.get(next);
      if (node && onSelectNodeRef.current) {
        onSelectNodeRef.current(node);
      }
    },
  });

  useEffect(() => {
    onModelReady?.(model);
    return () => onModelReady?.(null);
  }, [model, onModelReady]);

  const isFirstMount = useRef(true);
  useEffect(() => {
    if (isFirstMount.current) {
      isFirstMount.current = false;
      return;
    }
    model.resetPaths(paths);
    if (gitStatus) {
      model.setGitStatus(gitStatus);
    }
  }, [model, paths, gitStatus]);

  // `selectedPath` is the source of truth (it comes from the URL), so keep exactly that one selected.
  useEffect(() => {
    for (const path of model.getSelectedPaths()) {
      if (path !== selectedPath) {
        model.getItem(path)?.deselect();
      }
    }
    const item = selectedPath ? model.getItem(selectedPath) : undefined;
    if (item && !item.isSelected()) {
      item.select();
    }
  }, [model, paths, selectedPath]);

  return (
    <PierreFileTree
      className="h-full min-h-0 overflow-auto overscroll-contain pl-2"
      model={model}
      style={dark ? PIERRE_TREE_STYLE_DARK : PIERRE_TREE_STYLE_LIGHT}
    />
  );
}
