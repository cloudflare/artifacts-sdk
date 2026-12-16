import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { MultiFileDiff } from '@pierre/diffs/react';
import { Badge, Banner, Button, CloudflareLogo, Collapsible, Empty, LayerCard, Loader, Select } from '@cloudflare/kumo';
import {
  ArrowsClockwiseIcon,
  CheckCircleIcon,
  FlaskIcon,
  GitBranchIcon,
  GitDiffIcon,
  RobotIcon,
  SparkleIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import type { ArtifactDiffFile, ArtifactRefs } from '@cloudflare/artifacts';
import type { UseAgentContextTrayResult } from '@cloudflare/artifacts/react';
import { isTypingTarget } from './lib';
import { identityOf } from './people';
import type { AgentIcon, CommitIdentity } from './people';
import type { DiffStyle } from './lib';
import { PIERRE_STYLE_DARK, PIERRE_STYLE_LIGHT, PIERRE_THEME, PIERRE_UNSAFE_CSS_DARK, PIERRE_UNSAFE_CSS_LIGHT } from './pierreTheme';

const AGENT_ICONS: Record<AgentIcon, ReactNode> = {
  cloudflare: <CloudflareLogo variant="glyph" className="w-[70%]" />,
  robot: <RobotIcon weight="fill" className="size-[65%]" />,
  checks: <CheckCircleIcon weight="fill" className="size-[65%]" />,
  updates: <ArrowsClockwiseIcon weight="bold" className="size-[60%]" />,
};

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')).toUpperCase() || '?';
}

/**
 * Kumo has no Avatar yet: a rounded-square photo, initials, or an agent icon.
 * The corner radius scales with size (3px at 16px, 6px at 28px), since a
 * fixed radius turns small avatars into circles.
 */
export function Avatar({ identity, size = 18 }: { identity: CommitIdentity; size?: number }) {
  const [broken, setBroken] = useState(false);
  const box = 'inline-flex shrink-0 items-center justify-center overflow-hidden ring-1 ring-kumo-line';
  const style = { width: size, height: size, borderRadius: Math.max(2, Math.round(size * 0.2)) };
  if (identity.kind === 'agent') {
    return (
      <span className={`${box} bg-kumo-recessed text-kumo-default`} style={style} aria-hidden>
        {AGENT_ICONS[identity.icon]}
      </span>
    );
  }
  if (identity.avatarUrl && !broken) {
    return <img src={identity.avatarUrl} alt="" className={`${box} object-cover`} style={style} onError={() => setBroken(true)} />;
  }
  return (
    <span
      className={`${box} bg-kumo-tint font-semibold text-kumo-subtle`}
      style={{ ...style, fontSize: Math.round(size * 0.45) }}
      aria-hidden
    >
      {initialsOf(identity.name)}
    </span>
  );
}

/** Avatar, then the name, then an "agent" badge for agents, like GitHub's bot label. */
export function AuthorLabel({ author, size }: { author: { name: string; email: string }; size?: number }) {
  const identity = identityOf(author);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 align-middle">
      <Avatar identity={identity} size={size} />
      <span className="truncate font-medium text-kumo-default">{identity.name}</span>
      {identity.kind === 'agent' && (
        <Badge variant="outline" className="shrink-0">
          agent
        </Badge>
      )}
    </span>
  );
}

/**
 * Shown wherever tokens or clone credentials appear. The app never mints or
 * lists real tokens (see `demoTokens.ts`), so it must not look like it does.
 */
export function DemoNotice({ className }: { className?: string }) {
  return (
    <Banner
      variant="alert"
      icon={<FlaskIcon weight="fill" />}
      title="Demo: not connected to real Artifacts APIs"
      description={
        <>
          Tokens here are fake (<code className="font-mono">art_v2_demo_…</code>). A real app mints tokens on its
          server, after <code className="font-mono">authorize</code> checks the user.
        </>
      }
      className={className}
    />
  );
}

export function pierreOptions(dark: boolean) {
  return {
    theme: PIERRE_THEME,
    themeType: dark ? ('dark' as const) : ('light' as const),
    unsafeCSS: dark ? PIERRE_UNSAFE_CSS_DARK : PIERRE_UNSAFE_CSS_LIGHT,
  };
}

export function pierreStyle(dark: boolean) {
  return dark ? PIERRE_STYLE_DARK : PIERRE_STYLE_LIGHT;
}

/** Loading and error states shared by every query-driven pane. */
export function QueryState({ isLoading, error }: { isLoading: boolean; error: Error | null }) {
  if (error) {
    return (
      <div className="p-4">
        <Banner variant="error">{error.message}</Banner>
      </div>
    );
  }
  if (isLoading) {
    return (
      <div className="flex justify-center py-16">
        <Loader />
      </div>
    );
  }
  return null;
}

/** `/` opens a sidebar's file search from anywhere on the page, unless you are typing. */
export function useSlashToSearch(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !isTypingTarget(e.target) && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

const FULL_HASH_RE = /^[0-9a-f]{40}$/;

/**
 * Branch or tag picker. `value` undefined means the default branch. Refs are
 * short names (`main`, `v1.0`), the only form Artifacts resolves; a commit
 * hash in the URL shows as its short form.
 */
export function RefSelect({
  refs,
  value,
  onChange,
  open,
  onOpenChange,
  label = (name) => name,
  'aria-label': ariaLabel = 'Branch or tag',
}: {
  refs: ArtifactRefs | undefined;
  value: string | undefined;
  onChange: (ref: string | undefined) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What the closed select shows for the picked ref. */
  label?: (name: string) => string;
  'aria-label'?: string;
}) {
  const defaultBranch = refs?.defaultBranch ?? 'main';
  const current = value ?? defaultBranch;
  const items = useMemo(() => {
    const list = [
      ...(refs?.branches.length ? refs.branches : [{ name: defaultBranch }]).map((b) => ({ value: b.name, label: b.name })),
      ...(refs?.tags ?? []).map((t) => ({ value: t.name, label: `${t.name} (tag)` })),
    ];
    if (!list.some((i) => i.value === current)) {
      list.push({ value: current, label: FULL_HASH_RE.test(current) ? current.slice(0, 7) : current });
    }
    return list;
  }, [refs, defaultBranch, current]);
  return (
    <Select
      aria-label={ariaLabel}
      size="sm"
      className="w-full"
      value={current}
      items={items}
      open={open}
      onOpenChange={onOpenChange}
      renderValue={(val) => (
        <span className="flex min-w-0 items-center gap-1.5 leading-none">
          <GitBranchIcon className="size-3.5 shrink-0 text-kumo-subtle" />
          <span className="truncate font-mono text-xs leading-none">
            {label(items.find((i) => i.value === val)?.label ?? String(val))}
          </span>
        </span>
      )}
      onValueChange={(next) => {
        if (typeof next === 'string' && next) {onChange(next === defaultBranch ? undefined : next);}
      }}
    >
      {items.map((item) => (
        <Select.Option key={item.value} value={item.value} className="text-xs">
          <span className="font-mono text-xs">{item.label}</span>
        </Select.Option>
      ))}
    </Select>
  );
}

const STATUS_DOT: Record<ArtifactDiffFile['status'], string> = {
  added: 'bg-kumo-success',
  deleted: 'bg-kumo-danger',
  modified: 'bg-kumo-warning',
  renamed: 'bg-kumo-info',
};

export function DiffFileList({
  files,
  omittedFiles = 0,
  dark,
  diffStyle,
}: {
  files: ReadonlyArray<ArtifactDiffFile>;
  /** Changed files the diff left out (`ArtifactCommitDiff.omittedFiles`). */
  omittedFiles?: number;
  dark: boolean;
  diffStyle: DiffStyle;
}) {
  if (files.length === 0 && omittedFiles === 0) {
    return (
      <div className="py-16">
        <Empty icon={<GitDiffIcon size={40} />} title="No changed files" description="This revision has no file changes." />
      </div>
    );
  }
  return (
    <div className="divide-y divide-kumo-hairline">
      {omittedFiles > 0 && (
        <div className="p-3">
          <Banner variant="default">
            {omittedFiles.toLocaleString()} more changed {omittedFiles === 1 ? 'file is' : 'files are'} not shown. Clone the
            repository to see the full diff.
          </Banner>
        </div>
      )}
      {files.map((file) => (
        <section key={file.path} id={`diff-${file.path}`} className="min-w-0">
          <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-kumo-hairline bg-kumo-base px-4 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className={`inline-block size-1.5 shrink-0 rounded-full ${STATUS_DOT[file.status]}`} aria-label={file.status} />
              <code className="truncate font-mono text-xs font-medium text-kumo-default">
                {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
              <span className="text-kumo-success">+{file.additions}</span>
              <span className="text-kumo-danger">-{file.deletions}</span>
            </div>
          </div>
          {file.kind === 'binary' ? (
            <div className="px-4 py-6 text-xs text-kumo-subtle">Binary file changed.</div>
          ) : file.kind === 'too_large' ? (
            <div className="px-4 py-6 text-xs text-kumo-subtle">This file is too large to show here.</div>
          ) : (
            <div style={pierreStyle(dark)}>
              <MultiFileDiff
                oldFile={file.oldFile}
                newFile={file.newFile}
                disableWorkerPool
                options={{
                  disableFileHeader: true,
                  diffStyle,
                  diffIndicators: 'bars',
                  enableLineSelection: true,
                  hunkSeparators: 'line-info',
                  ...pierreOptions(dark),
                }}
              />
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

/** Attached code citations, docked under the code view. */
export function AgentContextPanel({ tray, notes }: { tray: UseAgentContextTrayResult; notes?: ReadonlyMap<string, string> }) {
  const [open, setOpen] = useState(true);
  if (tray.items.length === 0) {return null;}
  return (
    <div className="shrink-0 border-t border-kumo-hairline bg-kumo-base px-4 py-2">
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <div className="flex items-center justify-between gap-2">
          <Collapsible.Trigger
            render={(p) => (
              <Button {...p} variant="ghost" size="xs" icon={SparkleIcon}>
                Agent context ({tray.items.length})
              </Button>
            )}
          />
          <Button variant="ghost" size="xs" onClick={tray.clear}>
            Clear all
          </Button>
        </div>
        <Collapsible.Panel>
          <div className="mt-2 flex max-h-64 flex-col gap-2 overflow-auto">
            {tray.items.map((item) => (
              <LayerCard key={`${item.namespace}/${item.repo}:${item.citation}`}>
                <LayerCard.Secondary className="flex items-center justify-between gap-2 py-1.5">
                  <code className="truncate font-mono text-xs text-kumo-subtle">{item.citation}</code>
                  <Button
                    variant="ghost"
                    size="xs"
                    shape="square"
                    icon={<TrashIcon />}
                    aria-label="Remove attachment"
                    onClick={() => tray.remove(item)}
                  />
                </LayerCard.Secondary>
                <LayerCard.Primary className="p-0">
                  {notes?.get(item.citation) && (
                    <p className="m-0 border-b border-kumo-hairline px-2.5 py-2 text-sm text-kumo-default">{notes.get(item.citation)}</p>
                  )}
                  <pre className="m-0 overflow-x-auto p-2.5 font-mono text-xs text-kumo-default">{item.snippet}</pre>
                </LayerCard.Primary>
              </LayerCard>
            ))}
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}
