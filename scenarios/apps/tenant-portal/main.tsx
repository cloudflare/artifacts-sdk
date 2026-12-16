import { useMemo, useState } from 'react';
import { Banner, Button, Surface, Text } from '@cloudflare/kumo';
import {
  ArtifactsProvider,
  useCreateToken,
  useFile,
  useRepos,
} from '@cloudflare/artifacts/react';
import { createScenarioClient } from '../../shared/client';
import { mount } from '../../shared/mount';
import { QueryGate } from '../../shared/QueryGate';

/** What the host app knows about each signed-in user, independent of Artifacts. */
const USERS = {
  alice: ['tenant-a'],
  bob: ['tenant-b'],
  ops: ['tenant-a', 'tenant-b'],
  'signed-out': ['tenant-a'],
} as const satisfies Record<string, ReadonlyArray<string>>;
type User = keyof typeof USERS;

function RepoPanel({ namespace, repo }: { namespace: string; repo: string }) {
  const readme = useFile({ namespace, repo, ref: 'main', path: 'README.md' });
  const createToken = useCreateToken({ namespace, repo });
  return (
    <Surface className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3">
      <Text variant="heading3" as="h3">
        {namespace}/{repo}
      </Text>
      <QueryGate query={readme}>
        <pre data-testid="readme" className="text-xs">
          {readme.data?.file.contents}
        </pre>
      </QueryGate>
      <Button
        size="sm"
        variant="secondary"
        loading={createToken.isPending}
        onClick={() => {
          void createToken.mutate({ scope: 'read' }).catch(() => undefined);
        }}
      >
        Create read token
      </Button>
      {createToken.error && (
        <Banner variant="error">
          <span data-testid="mutation-error">{createToken.error.message}</span>
        </Banner>
      )}
      {createToken.data && <span data-testid="token-created">Token {createToken.data.id}</span>}
    </Surface>
  );
}

function TenantRepos({ namespace }: { namespace: string }) {
  const repos = useRepos({ namespace });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="flex flex-col gap-2" aria-label={`Repos in ${namespace}`}>
      <Text variant="secondary" size="xs">
        {namespace.toUpperCase()}
      </Text>
      <QueryGate query={repos}>
        <div className="flex flex-wrap gap-2">
          {(repos.data?.items ?? []).map((r) => (
            <Button key={r.id} size="sm" variant={open === r.name ? 'primary' : 'secondary'} onClick={() => setOpen(r.name)}>
              {r.name}
            </Button>
          ))}
        </div>
      </QueryGate>
      {open && <RepoPanel namespace={namespace} repo={open} />}
    </section>
  );
}

function Portal({ user }: { user: User }) {
  return (
    <div className="flex flex-col gap-4">
      {USERS[user].map((ns) => (
        <TenantRepos key={ns} namespace={ns} />
      ))}
      {user === 'alice' && (
        <details>
          <summary className="text-xs text-kumo-subtle">Tampered URL: alice asks for tenant-b</summary>
          <TenantRepos namespace="tenant-b" />
        </details>
      )}
    </div>
  );
}

function App() {
  const [user, setUser] = useState<User>('alice');
  const client = useMemo(() => createScenarioClient(user === 'signed-out' ? null : user), [user]);
  return (
    <div className="flex min-h-screen flex-col gap-4 p-4">
      <div className="flex items-center gap-2">
        <Text variant="heading3" as="h1">Tenant portal</Text>
        {(Object.keys(USERS) as Array<User>).map((u) => (
          <Button key={u} size="sm" variant={u === user ? 'primary' : 'secondary'} onClick={() => setUser(u)}>
            {u}
          </Button>
        ))}
      </div>
      {/* No `key`: swapping the client alone must drop the previous user's cached data. */}
      <ArtifactsProvider client={client}>
        <Portal key={user} user={user} />
      </ArtifactsProvider>
    </div>
  );
}

mount(<App />);
