import type {
  ArtifactCodeSelection,
  ArtifactDiffFile,
  ArtifactTreeEntry,
  DiffFileKind,
  DiffFileStatus,
} from './types.js';

/**
 * Extracts a normalized 1-indexed line range from file contents and builds a
 * structured `ArtifactCodeSelection` ready to pass into an AI agent prompt.
 */
export function extractCodeSelection(params: {
  namespace: string;
  repo: string;
  revision: string;
  path: string;
  contents: string;
  startLine: number;
  endLine: number;
}): ArtifactCodeSelection {
  const startLine = Math.max(1, Math.min(params.startLine, params.endLine));
  const endLine = Math.max(startLine, Math.max(params.startLine, params.endLine));
  const snippet = params.contents
    .split('\n')
    .slice(startLine - 1, endLine)
    .join('\n');
  const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  const shortRev = params.revision.length >= 7 ? params.revision.slice(0, 7) : params.revision;
  return {
    namespace: params.namespace,
    repo: params.repo,
    revision: params.revision,
    path: params.path,
    startLine,
    endLine,
    snippet,
    // Quoted like a patch header, so a newline in a file name cannot start a new line in a prompt.
    citation: `${gitQuotePath(params.path)}:${rangeLabel}@${shortRev}`,
  };
}

/**
 * Formats one or more `ArtifactCodeSelection` items into a prompt-ready
 * Markdown block with file/line/revision citations for AI coding agents.
 */
export function formatAgentContext(selections: ReadonlyArray<ArtifactCodeSelection>): string {
  return selections
    .map((s) => {
      // The extension of the file name only; a leading dot (`.env`) is not one,
      // and one with anything but letters and digits is dropped: it sits on the fence line.
      const name = s.path.slice(s.path.lastIndexOf('/') + 1);
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 && /^[A-Za-z0-9]+$/.test(name.slice(dot + 1)) ? name.slice(dot + 1) : '';
      // A fence longer than any backtick run in the snippet, so the snippet cannot close it.
      // A reduce, not Math.max(...runs): a long snippet can have more runs than a call takes arguments.
      const longestRun = (s.snippet.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
      const fence = '`'.repeat(Math.max(3, longestRun + 1));
      return `### ${s.citation}\n${fence}${ext}\n${s.snippet}\n${fence}`;
    })
    .join('\n\n');
}

const BINARY_SAMPLE_BYTES = 8000;
const MAX_LCS_LINES = 2500;

/**
 * Git-style binary heuristic: checks for NUL bytes or excessive non-printable
 * control characters in the first 8KB.
 */
export function isBinaryContent(input: string | Uint8Array): boolean {
  const len = Math.min(input.length, BINARY_SAMPLE_BYTES);
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const code = typeof input === 'string' ? input.charCodeAt(i) : (input[i] ?? 0);
    if (code === 0) {
      return true;
    }
    if (code < 7 || (code > 14 && code < 32)) {
      suspicious++;
    }
  }
  return len > 0 && suspicious / len > 0.3;
}

/** A blob's UTF-8 text, or `''` when it looks binary. */
export function blobText(bytes: Uint8Array) {
  const isBinary = isBinaryContent(bytes);
  return { text: isBinary ? '' : new TextDecoder('utf-8').decode(bytes), isBinary };
}

export function sortTreeEntries<T extends Pick<ArtifactTreeEntry, 'name' | 'type'>>(
  entries: ReadonlyArray<T>
): Array<T> {
  return [...entries].sort((a, b) => {
    const aIsTree = a.type === 'tree' ? 0 : 1;
    const bIsTree = b.type === 'tree' ? 0 : 1;
    if (aIsTree !== bIsTree) {
      return aIsTree - bIsTree;
    }
    return a.name.localeCompare(b.name);
  });
}

export interface TreeDiffEntry {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  oldHash: string | null;
  newHash: string | null;
  /** Git file mode (`100644`, `100755`, `120000`, `160000`), `null` on the missing side. */
  oldMode: string | null;
  newMode: string | null;
  /** Either side is a submodule commit, not a blob. */
  isGitlink?: boolean;
}

/** Control characters git writes as a letter after a backslash; others are octal. */
const GIT_ESCAPE_LETTERS = new Map([
  ['\u0007', 'a'], ['\b', 'b'], ['\t', 't'], ['\n', 'n'], ['\v', 'v'], ['\f', 'f'], ['\r', 'r'], ['"', '"'], ['\\', '\\'],
]);

/**
 * A path as git writes it in patch headers: in double quotes with C escapes
 * when it holds a quote, backslash or control character, so a file name with
 * a newline cannot forge header or hunk lines. Other bytes stay as they are,
 * like `core.quotePath=false`, so non-ASCII names read normally.
 */
function gitQuotePath(path: string): string {
  let escaped = '';
  let quoted = false;
  for (const char of path) {
    const code = char.charCodeAt(0);
    if (char === '"' || char === '\\' || code < 0x20 || code === 0x7f) {
      quoted = true;
      escaped += `\\${GIT_ESCAPE_LETTERS.get(char) ?? code.toString(8).padStart(3, '0')}`;
    } else {
      escaped += char;
    }
  }
  return quoted ? `"${escaped}"` : path;
}

/** The mode git writes for a blob entry. */
function entryMode(entry: ArtifactTreeEntry | undefined): string | null {
  if (!entry) {
    return null;
  }
  return entry.mode || (entry.type === 'exec' ? '100755' : entry.type === 'symlink' ? '120000' : entry.type === 'gitlink' ? '160000' : '100644');
}

/**
 * Compares two flattened path -> blob entry maps, detecting exact renames
 * when a deleted blob SHA matches an added blob SHA. A change of mode alone
 * (`chmod +x`) is a modification with the same hash on both sides.
 */
export function diffFlatTrees(
  oldTree: ReadonlyMap<string, ArtifactTreeEntry>,
  newTree: ReadonlyMap<string, ArtifactTreeEntry>
): Array<TreeDiffEntry> {
  const deletedByHash = new Map<string, Array<string>>();
  const addedPaths: Array<{ path: string; hash: string }> = [];
  const changes: Array<TreeDiffEntry> = [];

  const gitlink = (path: string) =>
    oldTree.get(path)?.type === 'gitlink' || newTree.get(path)?.type === 'gitlink';

  for (const [path, oldEntry] of oldTree) {
    const newEntry = newTree.get(path);
    if (!newEntry) {
      const list = deletedByHash.get(oldEntry.hash) ?? [];
      list.push(path);
      deletedByHash.set(oldEntry.hash, list);
    } else if (oldEntry.hash !== newEntry.hash || entryMode(oldEntry) !== entryMode(newEntry)) {
      changes.push({
        path,
        status: 'modified',
        oldHash: oldEntry.hash,
        newHash: newEntry.hash,
        oldMode: entryMode(oldEntry),
        newMode: entryMode(newEntry),
      });
    }
  }

  for (const [path, newEntry] of newTree) {
    if (!oldTree.has(path)) {
      addedPaths.push({ path, hash: newEntry.hash });
    }
  }

  for (const added of addedPaths) {
    const matchingDeleted = deletedByHash.get(added.hash);
    const oldPath = matchingDeleted?.shift();
    const newMode = entryMode(newTree.get(added.path));
    if (oldPath !== undefined) {
      changes.push({
        path: added.path,
        oldPath,
        status: 'renamed',
        oldHash: added.hash,
        newHash: added.hash,
        oldMode: entryMode(oldTree.get(oldPath)),
        newMode,
      });
    } else {
      changes.push({
        path: added.path,
        status: 'added',
        oldHash: null,
        newHash: added.hash,
        oldMode: null,
        newMode,
      });
    }
  }

  for (const [hash, paths] of deletedByHash) {
    for (const path of paths) {
      changes.push({
        path,
        status: 'deleted',
        oldHash: hash,
        newHash: null,
        oldMode: entryMode(oldTree.get(path)),
        newMode: null,
      });
    }
  }

  for (const change of changes) {
    if (gitlink(change.path) || (change.oldPath !== undefined && gitlink(change.oldPath))) {
      change.isGitlink = true;
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Marks a last line with no newline, so `a` and `a\n` differ and the patch can
 * say `\ No newline at end of file`. Text files hold no NUL (`isBinaryContent`).
 */
const NO_NEWLINE = '\u0000';

function splitLines(text: string): Array<string> {
  if (text.length === 0) {
    return [];
  }
  const lines = text.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  } else {
    lines[lines.length - 1] += NO_NEWLINE;
  }
  return lines;
}

/** One patch line, plus git's marker when it is a last line with no newline. */
function patchLines(prefix: string, line: string): Array<string> {
  return line.endsWith(NO_NEWLINE) ? [`${prefix}${line.slice(0, -1)}`, String.raw`\ No newline at end of file`] : [`${prefix}${line}`];
}

interface DiffOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
}

interface LineOps {
  ops: Array<DiffOp>;
  /** The changed middle was too long to match line by line. */
  approximate: boolean;
}

function computeLineOps(oldLines: Array<string>, newLines: Array<string>): LineOps {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: Array<DiffOp> = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i] ?? '' });
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  let approximate = false;

  if (a.length === 0) {
    for (const line of b) {
      ops.push({ type: 'insert', line });
    }
  } else if (b.length === 0) {
    for (const line of a) {
      ops.push({ type: 'delete', line });
    }
  } else if (a.length + b.length > MAX_LCS_LINES) {
    // Matching costs a.length * b.length: past the cap, show the middle as replaced.
    approximate = true;
    for (const line of a) {
      ops.push({ type: 'delete', line });
    }
    for (const line of b) {
      ops.push({ type: 'insert', line });
    }
  } else {
    const n = a.length;
    const m = b.length;
    const dp: Array<Int32Array> = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));

    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      if (!row || !nextRow) {
        continue;
      }
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ type: 'equal', line: a[i] ?? '' });
        i++;
        j++;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        ops.push({ type: 'delete', line: a[i] ?? '' });
        i++;
      } else {
        ops.push({ type: 'insert', line: b[j] ?? '' });
        j++;
      }
    }
    while (i < n) {
      ops.push({ type: 'delete', line: a[i++] ?? '' });
    }
    while (j < m) {
      ops.push({ type: 'insert', line: b[j++] ?? '' });
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    ops.push({ type: 'equal', line: oldLines[i] ?? '' });
  }

  return { ops, approximate };
}

interface UnifiedPatchResult {
  additions: number;
  deletions: number;
  patch: string;
  /** See `ArtifactDiffFile.approximate`. */
  approximate: boolean;
}

export function buildUnifiedPatch(options: {
  oldPath: string;
  newPath: string;
  status: DiffFileStatus;
  oldContents: string;
  newContents: string;
  /** Git modes; default `100644`. */
  oldMode?: string | null;
  newMode?: string | null;
  contextLines?: number;
}): UnifiedPatchResult {
  const { oldPath, newPath, status, oldContents, newContents, contextLines = 3 } = options;
  const oldMode = options.oldMode ?? '100644';
  const newMode = options.newMode ?? '100644';
  const oldLines = splitLines(oldContents);
  const newLines = splitLines(newContents);
  const { ops, approximate } = computeLineOps(oldLines, newLines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.type === 'insert') {
      additions++;
    } else if (op.type === 'delete') {
      deletions++;
    }
  }

  const a = gitQuotePath(`a/${oldPath}`);
  const b = gitQuotePath(`b/${newPath}`);
  const modeLines =
    status !== 'added' && status !== 'deleted' && oldMode !== newMode ? [`old mode ${oldMode}`, `new mode ${newMode}`] : [];
  const headerLines = [
    `diff --git ${a} ${b}`,
    ...modeLines,
    ...(status === 'added'
      ? [`new file mode ${newMode}`]
      : status === 'deleted'
        ? [`deleted file mode ${oldMode}`]
        : status === 'renamed'
          ? [`rename from ${gitQuotePath(oldPath)}`, `rename to ${gitQuotePath(newPath)}`]
          : []),
  ];
  const fileLines = [status === 'added' ? '--- /dev/null' : `--- ${a}`, status === 'deleted' ? '+++ /dev/null' : `+++ ${b}`];

  const changedIndices: Array<number> = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') {
      changedIndices.push(idx);
    }
  });

  if (changedIndices.length === 0) {
    // Like git: a rename or mode change with the same contents has no ---/+++ lines.
    const lines = status === 'added' || status === 'deleted' ? [...headerLines, ...fileLines] : headerLines;
    return { additions: 0, deletions: 0, patch: lines.join('\n') + '\n', approximate: false };
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks.at(-1);
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const bodyLines: Array<string> = [];
  // Line numbers advance once over the ops, hunk by hunk, not recounted from the top.
  let k = 0;
  let oldLine = 1;
  let newLine = 1;
  const advance = (op: DiffOp) => {
    if (op.type !== 'insert') {
      oldLine++;
    }
    if (op.type !== 'delete') {
      newLine++;
    }
  };
  for (const hunk of hunks) {
    for (; k < hunk.start; k++) {
      const op = ops[k];
      if (op) {
        advance(op);
      }
    }
    const oldStart = oldLine;
    const newStart = newLine;
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: Array<string> = [];
    for (; k <= hunk.end; k++) {
      const op = ops[k];
      if (!op) {
        continue;
      }
      advance(op);
      if (op.type === 'equal') {
        oldCount++;
        newCount++;
        hunkLines.push(...patchLines(' ', op.line));
      } else if (op.type === 'delete') {
        oldCount++;
        hunkLines.push(...patchLines('-', op.line));
      } else {
        newCount++;
        hunkLines.push(...patchLines('+', op.line));
      }
    }
    // An empty range starts at the line before it, like git (`-0,0` for a new file).
    bodyLines.push(`@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@`);
    // A loop, not push(...hunkLines): one hunk can have more lines than a call takes arguments.
    for (const line of hunkLines) {
      bodyLines.push(line);
    }
  }

  return {
    additions,
    deletions,
    patch: [...headerLines, ...fileLines, ...bodyLines].join('\n') + '\n',
    approximate,
  };
}

export function buildDiffFile(params: {
  entry: TreeDiffEntry;
  oldContents: string;
  newContents: string;
  /** Shorthand for `kind: 'binary'`. */
  isBinary?: boolean;
  kind?: DiffFileKind;
}): ArtifactDiffFile {
  const { entry, oldContents, newContents } = params;
  const kind: DiffFileKind = params.kind ?? (params.isBinary ? 'binary' : 'text');
  const isBinary = kind !== 'text';
  const oldPath = entry.oldPath ?? entry.path;

  const a = gitQuotePath(`a/${oldPath}`);
  const b = gitQuotePath(`b/${entry.path}`);
  const diff: UnifiedPatchResult = isBinary
    ? {
        additions: 0,
        deletions: 0,
        approximate: false,
        patch: kind === 'binary' ? `diff --git ${a} ${b}\nBinary files ${a} and ${b} differ\n` : `diff --git ${a} ${b}\nFile too large to diff\n`,
      }
    : buildUnifiedPatch({
        oldPath,
        newPath: entry.path,
        status: entry.status,
        oldContents,
        newContents,
        oldMode: entry.oldMode,
        newMode: entry.newMode,
      });

  return {
    path: entry.path,
    ...(entry.oldPath !== undefined && { oldPath: entry.oldPath }),
    status: entry.status,
    oldHash: entry.oldHash,
    newHash: entry.newHash,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
    oldFile: { name: oldPath, contents: isBinary ? '' : oldContents, cacheKey: entry.oldHash ?? `empty:${oldPath}` },
    newFile: { name: entry.path, contents: isBinary ? '' : newContents, cacheKey: entry.newHash ?? `empty:${entry.path}` },
    kind,
    isBinary: kind === 'binary',
    ...diff,
  };
}
