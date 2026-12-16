import { useState } from 'react';
import type { ReactNode } from 'react';
import { Badge, Banner, Button, ClipboardText, Input, LayerCard, Link, Loader, Tabs } from '@cloudflare/kumo';
import { GitForkIcon, KeyIcon, TrashIcon } from '@phosphor-icons/react';
import type { ArtifactRepo, ArtifactToken, TokenScope } from '@cloudflare/artifacts';
import { useCreateToken, useDeleteRepo, useForkRepo, useRevokeToken, useTokens } from '@cloudflare/artifacts/react';
import type { QueryState as SdkQueryState } from '@cloudflare/artifacts/react';
import { ConnectionControls } from './Chrome';
import type { ChromeProps } from './Chrome';
import { DeleteResource } from './components/kumo/delete-resource/delete-resource';
import { formatRelative, gitWithToken, pickOption } from './lib';
import { href, navigate } from './routes';
import type { Route } from './routes';

type SettingsRoute = Extract<Route, { page: 'settings' }>;

/** At most a day: Artifacts checks access only when it issues a token, so a long one outlives a removed writer. */
const TOKEN_TTL_SECONDS = { '1h': 3600, '1d': 86_400 } as const;

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <LayerCard>
      <LayerCard.Secondary>
        <div>
          <h2 className="m-0 text-sm font-semibold text-kumo-default">{title}</h2>
          {description && <p className="mt-0.5 mb-0 text-xs font-normal text-kumo-subtle">{description}</p>}
        </div>
      </LayerCard.Secondary>
      <LayerCard.Primary className="flex flex-col gap-3">{children}</LayerCard.Primary>
    </LayerCard>
  );
}

function TokenRow({ namespace, repo, token }: { namespace: string; repo: string; token: ArtifactToken }) {
  const revoke = useRevokeToken({ namespace, repo });
  return (
    <li className="flex items-center justify-between gap-3 py-2.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <code className="truncate font-mono text-kumo-default">{token.id}</code>
        <Badge variant="outline">{token.scope}</Badge>
        <Badge variant={token.state === 'active' ? 'success' : token.state === 'revoked' ? 'destructive' : 'neutral'}>
          {token.state}
        </Badge>
        <span className="hidden text-kumo-subtle sm:inline">
          {token.state === 'active' ? `expires ${new Date(token.expires_at).toLocaleDateString()}` : `created ${formatRelative(token.created_at)}`}
        </span>
      </div>
      <Button
        variant="ghost"
        size="xs"
        icon={<TrashIcon />}
        disabled={token.state !== 'active'}
        loading={revoke.isPending}
        onClick={() => void revoke.mutate(token.id)}
      >
        Revoke
      </Button>
    </li>
  );
}

export function SettingsPage({
  route,
  repo,
  chrome,
}: {
  route: SettingsRoute;
  repo: SdkQueryState<ArtifactRepo>;
  chrome: ChromeProps;
}) {
  const { namespace, repo: name } = route;
  const tokens = useTokens({ namespace, repo: name, state: 'all' });
  const createToken = useCreateToken({ namespace, repo: name });
  const forkRepo = useForkRepo({ namespace, repo: name });
  const deleteRepo = useDeleteRepo({ namespace });
  const [scope, setScope] = useState<TokenScope>('read');
  const [lifetime, setLifetime] = useState<keyof typeof TOKEN_TTL_SECONDS>('1h');
  const ttl = TOKEN_TTL_SECONDS[lifetime];
  const [forkName, setForkName] = useState(`${name}-fork`);
  const [deleting, setDeleting] = useState(false);

  const clone = gitWithToken(repo.data?.remote, ['clone', repo.data?.remote ?? '']);
  const trimmedFork = forkName.trim();

  return (
    <main className="min-h-0 flex-1 overflow-auto bg-kumo-base">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-6 py-8">
        <Section
          title="Clone"
          description="Put a token from below in the ARTIFACTS_TOKEN environment variable. The command sends it as a header, so it is not saved in .git/config."
        >
          {clone ? (
            <ClipboardText text={clone} size="sm" />
          ) : repo.data ? (
            <Banner variant="error">This repository has no Artifacts Git remote URL, so there is no command to copy.</Banner>
          ) : (
            <p className="m-0 text-xs text-kumo-subtle">The remote URL is loading…</p>
          )}
        </Section>

        <Section title="Repository tokens" description="Scoped Git credentials. A new token is shown once. In this demo, tokens are fake and never reach Artifacts.">
          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              variant="segmented"
              size="sm"
              value={scope}
              onValueChange={(v) => setScope(pickOption(['read', 'write'], v, 'read'))}
              tabs={[
                { value: 'read', label: 'Read' },
                { value: 'write', label: 'Write' },
              ]}
            />
            <Tabs
              variant="segmented"
              size="sm"
              value={lifetime}
              onValueChange={(v) => setLifetime(pickOption(['1h', '1d'], v, '1h'))}
              tabs={[
                { value: '1h', label: '1 hour' },
                { value: '1d', label: '1 day' },
              ]}
            />
            <Button
              variant="primary"
              size="sm"
              icon={<KeyIcon />}
              loading={createToken.isPending}
              onClick={() => void createToken.mutate({ scope, ttlSeconds: ttl })}
            >
              Create {scope} token
            </Button>
          </div>
          {createToken.error && <Banner variant="error">{createToken.error.message}</Banner>}
          {createToken.data && (
            <Banner variant="default">
              <div className="flex flex-col gap-2 text-xs">
                <span>New token. Copy it now; it is not shown again.</span>
                <ClipboardText text={createToken.data.plaintext} size="sm" />
              </div>
            </Banner>
          )}
          {tokens.isLoading ? (
            <div className="flex justify-center py-4">
              <Loader />
            </div>
          ) : tokens.error ? (
            <Banner variant="error">{tokens.error.message}</Banner>
          ) : (tokens.data?.items ?? []).length === 0 ? (
            <p className="m-0 text-xs text-kumo-subtle">No tokens yet.</p>
          ) : (
            <ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
              {(tokens.data?.items ?? []).map((t) => (
                <TokenRow key={t.id} namespace={namespace} repo={name} token={t} />
              ))}
            </ul>
          )}
        </Section>

        <Section title="Fork repository" description="Copy this repository, with its history, into a new one.">
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-72">
              <Input label="New repository name" size="sm" value={forkName} onChange={(e) => setForkName(e.target.value)} />
            </div>
            <Button
              variant="secondary"
              size="sm"
              icon={<GitForkIcon />}
              loading={forkRepo.isPending}
              disabled={!trimmedFork}
              onClick={() => void forkRepo.mutate({ name: trimmedFork })}
            >
              Fork
            </Button>
          </div>
          {forkRepo.error && <Banner variant="error">{forkRepo.error.message}</Banner>}
          {forkRepo.data && (
            <Banner variant="default">
              Forked <code className="font-mono">{forkRepo.data.name}</code> ({forkRepo.data.objects} Git objects copied).{' '}
              <Link href={href({ page: 'code', namespace, repo: forkRepo.data.name })}>Open it</Link>
            </Banner>
          )}
        </Section>

        <Section title="Data source" description="Where this app reads repositories from.">
          <ConnectionControls {...chrome} />
        </Section>

        <LayerCard>
          <LayerCard.Secondary>
            <h2 className="m-0 text-sm font-semibold text-kumo-danger">Delete repository</h2>
          </LayerCard.Secondary>
          <LayerCard.Primary className="flex flex-wrap items-center justify-between gap-3">
            <p className="m-0 text-xs text-kumo-subtle">Deletes the repository, its history and its tokens. This cannot be undone.</p>
            <Button variant="destructive" size="sm" onClick={() => setDeleting(true)}>
              Delete repository
            </Button>
          </LayerCard.Primary>
        </LayerCard>
      </div>
      <DeleteResource
        open={deleting}
        onOpenChange={setDeleting}
        resourceType="repository"
        resourceName={name}
        isDeleting={deleteRepo.isPending}
        errorMessage={deleteRepo.error?.message}
        onDelete={async () => {
          await deleteRepo.mutate(name);
          setDeleting(false);
          navigate({ page: 'repos' });
        }}
      />
    </main>
  );
}
