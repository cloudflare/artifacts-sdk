import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Badge, Banner, Button, Empty, Input, InputGroup, Loader, Popover, Select } from '@cloudflare/kumo';
import { ArrowRightIcon, FlowArrowIcon, GitBranchIcon, LightningIcon, MagnifyingGlassIcon, PlusIcon, RobotIcon } from '@phosphor-icons/react';
import { ArtifactsError } from '@cloudflare/artifacts';
import type { ArtifactRepoListItem } from '@cloudflare/artifacts';
import { useCommits, useCreateFromTemplate, useCreateRepo, useNamespaces, useReposAcross } from '@cloudflare/artifacts/react';
import { AppHeader } from './Chrome';
import type { ChromeProps } from './Chrome';
import { templates } from './config';
import { TemplateDots } from './TemplateDots';
import type { HubTemplate } from './config';
import { formatRelative, REPO_NAME_RE, subjectOf } from './lib';
import { Avatar } from './shared';
import { identityOf } from './people';
import { href, navigate } from './routes';

/** How many repos one page of the list shows. */
const PAGE_SIZE = 20;
/** `Select` value for "every namespace"; no namespace can be named `*`. */
const ALL = '*';

/**
 * The scope control: "All namespaces", or any set of them. Choosing a
 * namespace unchecks "All"; choosing "All", or unchecking the last one, goes
 * back to every namespace.
 */
function NamespaceScopeSelect({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<string>;
  value: ReadonlyArray<string>;
  onChange: (next: Array<string>) => void;
}) {
  const selected = value.length > 0 ? [...value] : [ALL];
  return (
    <Select<string, true>
      multiple
      size="sm"
      aria-label="Namespaces"
      className="w-48"
      value={selected}
      onValueChange={(next) => {
        const added = next.find((ns) => !selected.includes(ns));
        onChange(added === ALL ? [] : next.filter((ns) => ns !== ALL));
      }}
      renderValue={(chosen) =>
        chosen.includes(ALL) ? 'All namespaces' : chosen.length === 1 ? chosen[0] : `${chosen.length} namespaces`
      }
    >
      <Select.Option value={ALL}>All namespaces</Select.Option>
      <Select.Separator />
      {options.map((ns) => (
        <Select.Option key={ns} value={ns}>
          {ns}
        </Select.Option>
      ))}
    </Select>
  );
}

const NAME_RULE = 'Start with a letter or number. Then use letters, numbers, dots, dashes or underscores.';

/**
 * "Create repository" button and its popover, laid out like a Kumo LayerDialog
 * (title and field on a card, Cancel and Create in the footer), since a name
 * is all an empty repository needs.
 */
function CreateRepoPopover({
  namespace,
  open,
  onOpenChange,
  onCreated,
}: {
  namespace: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (name: string) => void;
}) {
  const create = useCreateRepo({ namespace });
  const [name, setName] = useState('');
  const trimmed = name.trim();
  const nameError = trimmed && !REPO_NAME_RE.test(trimmed) ? NAME_RULE : undefined;
  const canSubmit = REPO_NAME_RE.test(trimmed) && !create.isPending;
  return (
    <Popover.Root open={open} onOpenChange={(next) => !create.isPending && onOpenChange(next)}>
      <Popover.Trigger
        render={(p) => (
          <Button {...p} variant="primary" size="sm" icon={<PlusIcon />}>
            Create repository
          </Button>
        )}
      />
      <Popover.Content side="bottom" align="end" className="w-96 rounded-xl bg-kumo-elevated p-1.5 [&_[data-kumo-part=arrow]]:hidden">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit) {return;}
            void create.mutate({ name: trimmed }).then(() => {
              setName('');
              onCreated(trimmed);
            });
          }}
        >
          <div className="rounded-lg bg-kumo-base ring ring-kumo-hairline">
            <div className="px-4.5 py-4">
              <Popover.Title className="text-sm">Create repository</Popover.Title>
              <Popover.Description className="text-xs">An empty Git repository you can push to with a token.</Popover.Description>
            </div>
            <div className="flex flex-col gap-3 px-4.5 pt-0.5 pb-4.5">
              <Input label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-repo" error={nameError} autoFocus />
              {create.error && <Banner variant="error">{create.error.message}</Banner>}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 pt-1.75">
            <Popover.Close
              render={(p) => (
                <Button {...p} variant="ghost" className="hover:bg-kumo-fill/50" disabled={create.isPending}>
                  Cancel
                </Button>
              )}
            />
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!canSubmit}>
              Create
            </Button>
          </div>
        </form>
      </Popover.Content>
    </Popover.Root>
  );
}

function ElapsedSeconds({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{Math.max(0, Math.round((now - since) / 1000))}s</>;
}

/** What a failed import means for the user. */
function describeImportError(error: Error, template: HubTemplate): string {
  if (!(error instanceof ArtifactsError)) {return error.message;}
  if (error.isBusy) {return 'Artifacts is still copying the template. Open the repository in a minute.';}
  if (error.status === 422) {return 'Artifacts could not read this template. Check it is a public git repository, then try again.';}
  if (error.status === 413) {
    return template.depth === 1
      ? 'This template is over the import size limit, even with only its latest commit. Pick a smaller one.'
      : 'This template is over the import size limit. Give it depth: 1 in src/config.ts to copy only its latest commit.';
  }
  if (error.status === 403) {return `This server does not allow imports from that host. Add it to allowTemplateUrl.hosts. (${error.message})`;}
  return error.message;
}

/** Card icons for this example's own templates; others get a bolt. */
const TEMPLATE_ICONS = new Map<string, ReactNode>([
  ['my-agent', <RobotIcon key="agent" className="size-4" />],
  ['my-workflow', <FlowArrowIcon key="workflow" className="size-4" />],
]);

function TemplateCard({
  template,
  importing,
  startedAt,
  disabled,
  onUse,
}: {
  template: HubTemplate;
  importing: boolean;
  startedAt: number | null;
  disabled: boolean;
  onUse: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      className="group relative flex flex-col justify-between gap-4 overflow-hidden rounded-lg rounded-tr-none border border-kumo-hairline bg-kumo-base p-4 transition-[border-color,box-shadow] hover:border-kumo-line hover:shadow-xs has-[button:disabled]:opacity-60 has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-kumo-brand"
    >
      {/* Corner dot grid; a few dots hop on hover, then settle back into a full grid (TemplateDots.tsx). */}
      <TemplateDots hovered={hovered} />
      <div className="relative flex flex-col gap-2.5">
        <span className="flex size-8 items-center justify-center rounded-lg border border-kumo-hairline bg-kumo-recessed text-kumo-default">
          {TEMPLATE_ICONS.get(template.id) ?? <LightningIcon className="size-4" />}
        </span>
        <div className="flex flex-col gap-1">
          {/* Stretched over the card, so the whole card starts the import. */}
          <button
            type="button"
            disabled={disabled}
            onClick={onUse}
            className="cursor-pointer text-left text-sm font-semibold text-kumo-default outline-hidden after:absolute after:inset-0 disabled:cursor-wait"
          >
            {template.name}
          </button>
          {template.description && <span className="line-clamp-2 text-xs leading-relaxed text-kumo-subtle">{template.description}</span>}
          {/* Above the stretched button, so it opens the source instead of starting an import. */}
          <a
            href={template.url}
            target="_blank"
            rel="noreferrer"
            title={template.url}
            className="relative w-fit rounded-sm text-xs text-kumo-subtle hover:text-kumo-default hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand"
          >
            View source{template.licence ? ` · ${template.licence}` : ''}
          </a>
        </div>
      </div>
      <div className="relative flex items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(template.tags ?? '').split(' · ').filter(Boolean).map((tag) => (
            <Badge key={tag} variant="outline" className="px-1.5 py-0 text-[11px]/4">
              {tag}
            </Badge>
          ))}
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-kumo-subtle transition-colors group-hover:text-kumo-default">
          {importing ? (
            <>
              <Loader size="sm" />
              Importing… {startedAt !== null && <ElapsedSeconds since={startedAt} />}
            </>
          ) : (
            <>
              Start
              <ArrowRightIcon className="size-3 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
            </>
          )}
        </span>
      </div>
    </div>
  );
}

/** The first of `base`, `base-2`, `base-3`… that no repo uses yet. */
function freeName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {return base;}
  let n = 2;
  while (taken.has(`${base}-${n}`)) {n += 1;}
  return `${base}-${n}`;
}

/**
 * "Start from a template": this example's own list, from src/config.ts. A
 * click imports the template into a new repo named after it, then opens it.
 */
function TemplateGallery({
  namespace,
  taken,
  onCreated,
}: {
  namespace: string;
  taken: ReadonlySet<string>;
  onCreated: (name: string, ref: string | undefined) => void;
}) {
  const create = useCreateFromTemplate({ namespace });
  const [using, setUsing] = useState<HubTemplate>();
  const [failed, setFailed] = useState<{ template: HubTemplate; error: Error }>();
  if (templates.length === 0) {return null;}

  const use = (template: HubTemplate) => {
    setUsing(template);
    setFailed(undefined);
    const { url, branch, depth } = template;
    create.mutate({ repo: freeName(template.id, taken), template: { url, branch, depth } }).then(
      // Open the branch git HEAD really points at; `repo.default_branch` can be wrong after an import.
      (result) => onCreated(result.repo.name, result.defaultBranch ?? undefined),
      (error: unknown) => setFailed({ template, error: error instanceof Error ? error : new Error(String(error)) })
    );
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 flex items-center gap-2 text-sm font-semibold text-kumo-default">
          Start from a template
        </h2>
      </div>
      {failed && (
        <Banner variant="error">
          <span className="flex flex-wrap items-center justify-between gap-2">
            {describeImportError(failed.error, failed.template)}
            <Button size="xs" variant="secondary" onClick={() => use(failed.template)}>
              Try again
            </Button>
          </span>
        </Banner>
      )}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {templates.map((t) => (
          <TemplateCard
            key={t.id}
            template={t}
            importing={create.isPending && using?.id === t.id}
            startedAt={create.startedAt}
            disabled={create.isPending}
            onUse={() => use(t)}
          />
        ))}
      </div>
    </section>
  );
}

function RepoListRow({ repo, showNamespace }: { repo: ArtifactRepoListItem; showNamespace: boolean }) {
  const { namespace } = repo;
  const head = useCommits({ namespace, repo: repo.name, limit: 1 }).data?.items[0];
  const to = href({ page: 'code', namespace, repo: repo.name });
  const busy = repo.status === 'importing' || repo.status === 'forking';
  const source = repo.source?.replace(/^git:/, '');
  const author = head ? identityOf(head.author) : undefined;
  let description = repo.description;
  if (busy) {
    description = repo.status === 'importing' && source ? `Importing from ${source}` : (description ?? 'Setting up…');
  }
  return (
    <li>
      {/* The whole row opens the repository. */}
      <a href={to} className="flex min-w-0 items-center gap-4 px-5 py-4 transition-colors hover:bg-kumo-tint/50 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span title={repo.name} className="min-w-0 truncate text-sm font-semibold text-kumo-default">
              {repo.name}
            </span>
            {showNamespace && <span className="shrink-0 text-xs text-kumo-subtle">{namespace}</span>}
          </div>
          {description && <p className="m-0 truncate text-[13px]/5 text-kumo-subtle">{description}</p>}
        </div>
        {busy ? (
          <span className="flex shrink-0 items-center gap-2 text-xs text-kumo-default">
            <span aria-hidden className="size-1.5 rounded-full bg-kumo-warning" />
            {repo.status === 'importing' ? 'Importing' : 'Forking'}
          </span>
        ) : (
          head &&
          author && (
            // Who touched it last, and when; the commit itself is in the tooltip.
            <span title={`${author.name}: ${subjectOf(head.message)}`} className="flex shrink-0 items-center gap-2 text-xs text-kumo-subtle">
              {formatRelative(head.committedAt)}
              <Avatar identity={author} size={20} />
            </span>
          )
        )}
      </a>
    </li>
  );
}

export function RepoListPage({ chrome, namespaces: chosen = [] }: { chrome: ChromeProps; namespaces?: Array<string> }) {
  const namespaces = useNamespaces({ limit: 200 });
  const nsNames = useMemo(() => (namespaces.data?.items.map((n) => n.namespace) ?? []).sort(), [namespaces.data]);
  const [query, setQuery] = useState('');
  const search = useDebounced(query.trim(), 200);
  // Cursors of this page and the ones before it, so Previous can go back. A
  // cursor only continues its own listing: a new scope or search starts over.
  const listing = `${chosen.join(',')}?${search}`;
  const [paging, setPaging] = useState<{ listing: string; cursors: Array<string | undefined> }>({ listing, cursors: [undefined] });
  const cursors = paging.listing === listing ? paging.cursors : [undefined];
  const setCursors = (update: (c: Array<string | undefined>) => Array<string | undefined>) => setPaging({ listing, cursors: update(cursors) });
  const cursor = cursors.at(-1);
  const repos = useReposAcross({ scope: chosen.length > 0 ? chosen : 'all', limit: PAGE_SIZE, search: search || undefined, cursor });
  const page = repos.data;
  const [creating, setCreating] = useState(false);

  // Create where the user is looking: the one chosen namespace, else the first.
  const createNamespace = chosen.length === 1 ? (chosen[0] ?? 'acme-agents') : (nsNames[0] ?? 'acme-agents');
  const taken = useMemo(
    () => new Set((page?.items ?? []).filter((r) => r.namespace === createNamespace).map((r) => r.name)),
    [page, createNamespace]
  );
  const open = (name: string, ref?: string) => {
    repos.refetch();
    navigate({ page: 'code', namespace: createNamespace, repo: name, ref });
  };
  const showNamespace = (page?.namespaces.length ?? 0) > 1;
  const tooMany = repos.error?.status === 413;

  return (
    <div className="flex min-h-dvh flex-col bg-kumo-recessed">
      <AppHeader
        chrome={chrome}
        crumbs={<span className="px-1 font-semibold text-kumo-default">Artifacts</span>}
        actions={
          <CreateRepoPopover
            namespace={createNamespace}
            open={creating}
            onOpenChange={setCreating}
            onCreated={(name) => {
              setCreating(false);
              open(name);
            }}
          />
        }
      />
      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-6 pt-3 pb-12">

        <TemplateGallery namespace={createNamespace} taken={taken} onCreated={open} />

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="m-0 text-base font-semibold text-kumo-default">Repositories</h1>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {/* One namespace has nothing to choose between. */}
              {nsNames.length > 1 && <NamespaceScopeSelect options={nsNames} value={chosen} onChange={(next) => navigate({ page: 'repos', namespaces: next }, { replace: true })} />}
              <div className="w-full sm:w-64">
                {/* Same surface as the template cards and repo list below. */}
                <InputGroup size="sm" className="bg-kumo-base">
                  <InputGroup.Addon align="start">
                    <MagnifyingGlassIcon className="size-3.5 text-kumo-subtle" />
                  </InputGroup.Addon>
                  <InputGroup.Input
                    aria-label="Search repositories"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search repositories..."
                  />
                </InputGroup>
              </div>
            </div>
          </div>

          {page && page.errors.length > 0 && (
            <Banner
              variant="error"
              title="Some repositories did not load"
              description={`Repositories in ${page.errors.map((e) => e.namespace).join(', ')} could not be loaded (${page.errors[0]?.error.message}). The list shows the rest.`}
              action={
                <Banner.Action variant="secondary" onClick={() => repos.refetch()}>
                  Try again
                </Banner.Action>
              }
            />
          )}

          {tooMany ? (
            <Banner
              variant="alert"
              title="Too many namespaces to list together"
              description="Pick the namespaces you want to see with the namespace filter."
            />
          ) : repos.error ? (
            <Banner variant="error" title="Repositories did not load" description={repos.error.message} action={<Banner.Action variant="secondary" onClick={() => repos.refetch()}>Try again</Banner.Action>} />
          ) : !page ? (
            <div className="flex justify-center py-20">
              <Loader />
            </div>
          ) : page.items.length === 0 ? (
            <div className="rounded-lg border border-kumo-hairline bg-kumo-base py-12">
              {search ? (
                <Empty icon={<MagnifyingGlassIcon size={40} />} title="No matches" description="No repositories match your search." />
              ) : (
                <Empty
                  icon={<GitBranchIcon size={40} />}
                  title={chosen.length === 1 ? `No repositories in ${chosen[0]} yet` : 'No repositories yet'}
                  description="Create a repository, then push to it with a token."
                  contents={
                    <Button variant="primary" icon={<PlusIcon />} onClick={() => setCreating(true)}>
                      Create repository
                    </Button>
                  }
                />
              )}
            </div>
          ) : (
            <>
              <ul className="m-0 list-none divide-y divide-kumo-hairline overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base p-0">
                {page.items.map((repo) => (
                  <RepoListRow key={`${repo.namespace}/${repo.name}`} repo={repo} showNamespace={showNamespace} />
                ))}
              </ul>
              {(cursors.length > 1 || page.hasMore) && (
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="secondary" disabled={cursors.length <= 1} onClick={() => setCursors((c) => c.slice(0, -1))}>
                    Previous
                  </Button>
                  <Button size="sm" variant="secondary" disabled={!page.hasMore || !page.cursor} onClick={() => setCursors((c) => [...c, page.cursor])}>
                    Next
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}
