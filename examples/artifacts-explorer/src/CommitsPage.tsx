import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Empty } from '@cloudflare/kumo';
import { ArrowLeftIcon, GitCommitIcon, GitDiffIcon } from '@phosphor-icons/react';
import type { ArtifactRefs } from '@cloudflare/artifacts';
import { useCommitDiff, useCommits, useRefs } from '@cloudflare/artifacts/react';
import { formatRelative, subjectOf } from './lib';
import { href, navigate } from './routes';
import type { Route } from './routes';
import { AuthorLabel, QueryState, RefSelect } from './shared';

/** The Diffs tab (`commits`: compare branches) or History (`history`: every commit, from the Code page). */
type CommitsRoute = Extract<Route, { page: 'commits' | 'history' }>;


/** `N files +a -d` for one commit. A diff per row is costly, so it loads only once the row is on screen. */
function CommitStats({ namespace, repo, hash }: { namespace: string; repo: string; hash: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) {return;}
    const io = new IntersectionObserver(([entry]) => entry?.isIntersecting && setVisible(true));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const diff = useCommitDiff({ namespace, repo, hash, enabled: visible });
  const stats = diff.data?.stats;
  return (
    <span ref={ref} className="hidden font-mono text-xs whitespace-nowrap text-kumo-subtle tabular-nums md:inline">
      {stats ? (
        <>
          {stats.filesChanged} files · <span className="text-kumo-success">+{stats.additions}</span>{' '}
          <span className="text-kumo-danger">-{stats.deletions}</span>
        </>
      ) : (
        <span className="inline-block h-3 w-24 animate-pulse rounded bg-kumo-tint motion-reduce:animate-none" />
      )}
    </span>
  );
}

/**
 * The Diffs tab: pick two branches and open their diff (`compareBranches`:
 * changes on head since it left base). An empty state with its action, no box.
 */
function CompareChanges({ namespace, repo, refs }: { namespace: string; repo: string; refs: ArtifactRefs | undefined }) {
  const defaultBranch = refs?.defaultBranch ?? 'main';
  const [base, setBase] = useState<string>();
  const [head, setHead] = useState<string>();
  const pickedBase = base ?? defaultBranch;
  const pickedHead = head ?? refs?.branches.find((b) => b.name !== pickedBase)?.name ?? pickedBase;
  const oneBranch = (refs?.branches.length ?? 0) < 2;
  return (
    <Empty
      className="border-0 bg-transparent"
      icon={<GitDiffIcon size={40} />}
      title="Compare changes"
      description={
        oneBranch
          ? `This repository has one branch. Push another to compare it with ${defaultBranch}.`
          : `See what changed on a branch since it left ${defaultBranch}.`
      }
      contents={
        <div className="flex flex-wrap items-center justify-center gap-2">
          <div className="w-44">
            <RefSelect refs={refs} value={pickedBase} onChange={(v) => setBase(v ?? defaultBranch)} label={(n) => `base: ${n}`} aria-label="Base branch" />
          </div>
          <ArrowLeftIcon aria-hidden className="size-3.5 text-kumo-subtle" />
          <div className="w-72">
            <RefSelect refs={refs} value={pickedHead} onChange={(v) => setHead(v ?? defaultBranch)} label={(n) => `compare: ${n}`} aria-label="Compare branch" />
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={oneBranch || pickedBase === pickedHead}
            onClick={() => navigate({ page: 'compare', namespace, repo, base: pickedBase, head: pickedHead })}
          >
            Compare
          </Button>
        </div>
      }
    />
  );
}

export function CommitsPage({ route }: { route: CommitsRoute }) {
  return route.page === 'commits' ? <ComparePage namespace={route.namespace} repo={route.repo} /> : <HistoryPage route={route} />;
}

function ComparePage({ namespace, repo }: { namespace: string; repo: string }) {
  const refs = useRefs({ namespace, repo });
  return (
    <main className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-kumo-base p-6">
      {refs.data ? <CompareChanges namespace={namespace} repo={repo} refs={refs.data} /> : <QueryState isLoading={refs.isLoading} error={refs.error} />}
    </main>
  );
}

function HistoryPage({ route }: { route: Extract<Route, { page: 'history' }> }) {
  const { namespace, repo } = route;
  const refs = useRefs({ namespace, repo });
  const log = useCommits({ namespace, repo, ref: route.ref, limit: 30 });
  const commits = log.data?.items ?? [];

  return (
    <main className="min-h-0 flex-1 overflow-auto bg-kumo-base">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8">
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <h1 className="m-0 text-sm font-semibold text-kumo-default">History</h1>
            <div className="w-48">
              <RefSelect
                refs={refs.data}
                value={route.ref}
                onChange={(ref) => navigate({ page: 'history', namespace, repo, ref })}
              />
            </div>
          </div>

          {!log.data ? (
            <QueryState isLoading={log.isLoading} error={log.error} />
          ) : commits.length === 0 ? (
            <div className="rounded-lg border border-kumo-hairline py-12">
              <Empty icon={<GitCommitIcon size={40} />} title="No commits" description="Nothing has been pushed to this revision yet." />
            </div>
          ) : (
            <ol className="m-0 list-none divide-y divide-kumo-hairline overflow-hidden rounded-lg border border-kumo-hairline p-0">
              {commits.map((c) => (
                <li key={c.hash}>
                  {/* The whole row opens the commit's diff. */}
                  <a
                    href={href({ page: 'commit', namespace, repo, hash: c.hash })}
                    className="flex items-center justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-kumo-tint focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="truncate text-sm font-semibold text-kumo-default">{subjectOf(c.message)}</span>
                      <span className="flex min-w-0 items-center gap-1 text-xs text-kumo-subtle">
                        <AuthorLabel author={c.author} />
                        <span className="shrink-0">committed {formatRelative(c.committedAt)}</span>
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <CommitStats namespace={namespace} repo={repo} hash={c.hash} />
                      <Badge variant="outline">
                        <span className="font-mono">{c.hash.slice(0, 7)}</span>
                      </Badge>
                    </div>
                  </a>
                </li>
              ))}
            </ol>
          )}

          {log.data?.hasMore && (
            <div className="flex justify-center">
              <Button variant="secondary" loading={log.isFetching} onClick={log.loadOlder}>
                Load older
              </Button>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
