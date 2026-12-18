import { useMemo, useRef, useState } from 'react';
import { Badge, Button, Surface, Text } from '@cloudflare/kumo';
import { PaperPlaneRightIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import type { ArtifactTreeNode } from '@cloudflare/artifacts';
import type { LineRange } from '@cloudflare/artifacts/react';
import {
  ArtifactsProvider,
  useAgentContextTray,
  useCodeSelection,
  useCommits,
  useFile,
  useFileTree,
} from '@cloudflare/artifacts/react';
import { createScenarioClient } from '../../shared/client';
import { mount } from '../../shared/mount';
import { QueryGate } from '../../shared/QueryGate';

const NAMESPACE = 'tenant-a';
const REPO = 'storefront';

function flattenFiles(nodes: ReadonlyArray<ArtifactTreeNode>): Array<ArtifactTreeNode> {
  return nodes.flatMap((node) => (node.type === 'tree' ? flattenFiles(node.children ?? []) : [node]));
}

/** Plain numbered lines; click a line number to select it, shift-click to extend. */
function SelectableCode({
  contents,
  range,
  onRange,
}: {
  contents: string;
  range: LineRange | null;
  onRange: (range: LineRange) => void;
}) {
  const anchor = useRef<number | null>(null);
  const lines = contents.replace(/\n$/, '').split('\n');
  return (
    <table className="min-w-full border-collapse font-mono text-xs leading-5">
      <tbody>
        {lines.map((line, index) => {
          const n = index + 1;
          const selected = range !== null && n >= range.start && n <= range.end;
          return (
            <tr key={n} data-line={n} className={selected ? 'bg-kumo-tint' : undefined}>
              <td className="w-px pr-3 pl-3 text-right align-top">
                <button
                  type="button"
                  aria-label={`Line ${n}`}
                  className="cursor-pointer text-kumo-subtle"
                  onClick={(event) => {
                    const from = event.shiftKey && anchor.current !== null ? anchor.current : n;
                    anchor.current = from;
                    onRange({ start: Math.min(from, n), end: Math.max(from, n) });
                  }}
                >
                  {n}
                </button>
              </td>
              <td className="pr-4 align-top whitespace-pre">{line}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ContextTray({
  tray,
  onAsk,
}: {
  tray: ReturnType<typeof useAgentContextTray>;
  onAsk: (prompt: string) => void;
}) {
  return (
    <Surface className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3">
      <Text variant="secondary" size="xs">
        AGENT CONTEXT ({tray.items.length})
      </Text>
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Agent context">
        {tray.items.map((item) => (
          <li key={`${item.namespace}/${item.repo}:${item.citation}`} className="flex items-center justify-between gap-2 text-xs">
            <code>{item.citation}</code>
            <Button
              variant="ghost"
              size="sm"
              icon={<XIcon />}
              aria-label={`Remove ${item.citation}`}
              onClick={() => tray.remove(item)}
            />
          </li>
        ))}
      </ul>
      <Button
        variant="primary"
        size="sm"
        icon={<PaperPlaneRightIcon />}
        disabled={tray.items.length === 0}
        onClick={() => {
          onAsk(tray.toPromptBlock());
          tray.clear();
        }}
      >
        Ask agent
      </Button>
    </Surface>
  );
}

function Workspace() {
  const commits = useCommits({ namespace: NAMESPACE, repo: REPO });
  const [revision, setRevision] = useState<string | undefined>();
  const activeCommit = commits.data?.items.find((c) => c.hash === revision) ?? commits.data?.items[0];
  const tree = useFileTree({ namespace: NAMESPACE, repo: REPO, hash: activeCommit?.treeHash, enabled: Boolean(activeCommit) });
  const files = useMemo(() => flattenFiles(tree.data ?? []), [tree.data]);
  const [path, setPath] = useState('src/cart.ts');
  const activeNode = files.find((f) => f.path === path);
  const file = useFile({ namespace: NAMESPACE, repo: REPO, ref: activeCommit?.hash, path, blobHash: activeNode?.hash, enabled: Boolean(activeCommit) });
  const selection = useCodeSelection({
    namespace: NAMESPACE,
    repo: REPO,
    revision: activeCommit?.hash,
    path,
    contents: file.data?.file.contents,
  });
  const tray = useAgentContextTray();
  const [messages, setMessages] = useState<Array<{ id: number; text: string }>>([]);

  return (
    <div className="grid min-h-screen grid-cols-[1fr_360px] gap-4 p-4">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Text variant="heading3" as="h1">Agent workspace</Text>
          <select
            aria-label="Revision"
            className="rounded-md border border-kumo-hairline bg-kumo-elevated px-2 py-1 text-xs"
            value={activeCommit?.hash ?? ''}
            onChange={(e) => setRevision(e.target.value)}
          >
            {(commits.data?.items ?? []).map((c) => (
              <option key={c.hash} value={c.hash}>
                {c.hash.slice(0, 7)} {c.message}
              </option>
            ))}
          </select>
          <select
            aria-label="File"
            className="rounded-md border border-kumo-hairline bg-kumo-elevated px-2 py-1 text-xs"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          >
            {files.map((f) => (
              <option key={f.path} value={f.path}>
                {f.path}
              </option>
            ))}
          </select>
          {selection.selection && (
            <>
              <Badge variant="outline">{selection.selection.citation}</Badge>
              <Button
                variant="secondary"
                size="sm"
                icon={<PlusIcon />}
                onClick={() => {
                  if (selection.selection) {
                    tray.add(selection.selection);
                  }
                  selection.clear();
                }}
              >
                Add to context
              </Button>
            </>
          )}
        </div>
        <Surface className="min-w-0 overflow-auto rounded-lg border border-kumo-hairline bg-kumo-base py-2">
          <QueryGate query={file}>
            {file.data && (
              <SelectableCode contents={file.data.file.contents} range={selection.range} onRange={selection.setRange} />
            )}
          </QueryGate>
        </Surface>
      </div>
      <div className="flex flex-col gap-3">
        <ContextTray tray={tray} onAsk={(text) => setMessages((m) => [...m, { id: m.length, text }])} />
        <Surface className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3">
          <Text variant="secondary" size="xs">
            CHAT
          </Text>
          {messages.map((message) => (
            <pre key={message.id} data-testid="agent-prompt" className="overflow-auto whitespace-pre-wrap text-xs">
              {message.text}
            </pre>
          ))}
        </Surface>
      </div>
    </div>
  );
}

const client = createScenarioClient('alice');
mount(
  <ArtifactsProvider client={client}>
    <Workspace />
  </ArtifactsProvider>
);
