import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Banner, Button, Empty, Select } from '@cloudflare/kumo';
import { GitBranchIcon } from '@phosphor-icons/react';
import { useAgentContextTray, useCommits, useRepo, useRepos } from '@cloudflare/artifacts/react';
import { AppHeader, CodeMenu, RepoNav } from './Chrome';
import type { ChromeProps } from './Chrome';
import { CodePage } from './CodePage';
import { CommitsPage } from './CommitsPage';
import { DiffPage } from './DiffPage';
import { href, navigate } from './routes';
import type { RepoPage } from './routes';
import { SettingsPage } from './SettingsPage';

/** `Artifacts / repo`: a link home, then a select that switches to another repo in the namespace. */
function RepoCrumbs({ namespace, name }: { namespace: string; name: string }) {
  const repos = useRepos({ namespace, limit: 200 });
  const items = useMemo(
    () => (repos.data?.items ?? [{ name }]).map((r) => ({ value: r.name, label: r.name })),
    [repos.data, name]
  );
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'repos' })}>
        Artifacts
      </Button>
      <span aria-hidden="true" className="text-kumo-subtle select-none">
        /
      </span>
      <Select
        aria-label="Switch repository"
        size="sm"
        value={name}
        items={items}
        className="max-w-[360px] bg-transparent shadow-none ring-0 hover:bg-kumo-tint data-[popup-open]:bg-kumo-tint [&>span:last-child]:opacity-0 [&>span:last-child]:transition-opacity hover:[&>span:last-child]:opacity-100 data-[popup-open]:[&>span:last-child]:opacity-100"
        renderValue={(val) => (
          <span title={String(val)} className="block max-w-[320px] truncate leading-none font-semibold text-kumo-default">
            {String(val)}
          </span>
        )}
        onValueChange={(next) => {
          if (typeof next === 'string' && next && next !== name) {navigate({ page: 'code', namespace, repo: next });}
        }}
      >
        {items.map((item) => (
          <Select.Option key={item.value} value={item.value} className="text-xs">
            <span className="block max-w-[420px] truncate text-xs font-medium">{item.label}</span>
          </Select.Option>
        ))}
      </Select>
    </>
  );
}

/**
 * The page body: a rounded card that sits under the two-row header.
 * `isolate` keeps its sticky, z-indexed rows (diff file headers) below
 * popovers such as Code, which portal to the body with no z-index.
 */
function PageCard({ children }: { children: ReactNode }) {
  return (
    <div className="isolate flex min-h-0 flex-1 overflow-hidden rounded-t-xl bg-kumo-base shadow-xs ring ring-kumo-line">{children}</div>
  );
}

export function RepoLayout({ route, chrome }: { route: RepoPage; chrome: ChromeProps }) {
  const { namespace, repo: name } = route;
  const repo = useRepo({ namespace, repo: name });
  const ref = route.page === 'code' ? route.ref : undefined;
  // With no ref, Artifacts returns the default branch. HEAD and refs/heads/* do not resolve.
  const log = useCommits({ namespace, repo: name, ref, limit: 30 });
  // Lives here, not in the Code page, so attached context survives moving between tabs.
  const tray = useAgentContextTray();
  // What the user asked about each selection, keyed by citation. The SDK tray holds the code only.
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map());

  const crumbs = (
    <>
      <RepoCrumbs namespace={namespace} name={name} />
    </>
  );

  if (repo.error) {
    return (
      <div className="flex h-dvh flex-col bg-kumo-recessed">
        <AppHeader chrome={chrome} crumbs={crumbs} />
        <PageCard>
          <div className="flex flex-1 items-center justify-center p-8">
            {repo.error?.isNotFound ? (
              <Empty
                // Already on the page card, so drop Empty's own border and fill.
                className="border-0 bg-transparent"
                icon={<GitBranchIcon size={40} />}
                title="Repository not found"
                description={`There is no repository named ${name}, or you cannot see it.`}
                contents={
                  <Button variant="secondary" onClick={() => navigate({ page: 'repos' })}>
                    All repositories
                  </Button>
                }
              />
            ) : (
              <Banner variant="error">
                {repo.error.message} <a href={href({ page: 'repos' })}>Back to repositories</a>
              </Banner>
            )}
          </div>
        </PageCard>
      </div>
    );
  }

  // An empty repo has nothing to browse or clone: the Code page shows the push steps on their own.
  const isEmpty = route.page === 'code' && !ref && log.data?.items.length === 0;

  return (
    <div className="flex h-dvh flex-col bg-kumo-recessed">
      <AppHeader chrome={chrome} crumbs={crumbs}>
        {!isEmpty && (
          <div className="flex items-center justify-between gap-3">
            <RepoNav route={route} />
            <CodeMenu repo={repo.data} />
          </div>
        )}
      </AppHeader>
      <PageCard>
        {route.page === 'code' && (
          <CodePage
            route={route}
            log={log}
            dark={chrome.dark}
            tray={tray}
            notes={notes}
            onSendToAgent={(picked, note) => {
              tray.add(picked);
              setNotes((prev) => new Map(prev).set(picked.citation, note));
            }}
          />
        )}
        {(route.page === 'commits' || route.page === 'history') && <CommitsPage key={`${route.page}:${route.ref ?? ''}`} route={route} />}
        {(route.page === 'commit' || route.page === 'compare') && <DiffPage route={route} dark={chrome.dark} />}
        {route.page === 'settings' && <SettingsPage route={route} repo={repo} chrome={chrome} />}
      </PageCard>
    </div>
  );
}
