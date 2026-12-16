import { Surface, Text } from '@cloudflare/kumo';
import { ArtifactsProvider, useFile, useCommits } from '@cloudflare/artifacts/react';
import { createScenarioClient } from '../../shared/client';
import { mount } from '../../shared/mount';
import { QueryGate } from '../../shared/QueryGate';

function ReadmeWidget({ id, namespace }: { id: string; namespace: string }) {
  const readme = useFile({ namespace, repo: 'storefront', ref: 'main', path: 'README.md' });
  const commits = useCommits({ namespace, repo: 'storefront' });
  return (
    <Surface data-testid={id} className="flex flex-col gap-1 rounded-lg border border-kumo-hairline bg-kumo-base p-3">
      <Text variant="secondary" size="xs">
        {id} · {namespace}/storefront · {commits.data?.items.length ?? '…'} commits
      </Text>
      <QueryGate query={readme}>
        <pre className="text-xs">{readme.data?.file.contents}</pre>
      </QueryGate>
    </Surface>
  );
}

// Host-app sections with their own clients and providers, plus two widgets sharing one.
// The bob widget reads the same namespace as the ops widgets, so a shared cache would leak.
const opsClient = createScenarioClient('ops');
const bobClient = createScenarioClient('bob');
const opsClientForTenantB = createScenarioClient('ops', { 'x-widget': 'tenant-b' });

mount(
  <div className="grid grid-cols-3 gap-3 p-4">
    <ArtifactsProvider client={opsClient}>
      <ReadmeWidget id="widget-a1" namespace="tenant-a" />
      <ReadmeWidget id="widget-a2" namespace="tenant-a" />
    </ArtifactsProvider>
    <ArtifactsProvider client={bobClient}>
      <ReadmeWidget id="widget-bob" namespace="tenant-a" />
    </ArtifactsProvider>
    <ArtifactsProvider client={opsClientForTenantB}>
      <ReadmeWidget id="widget-b" namespace="tenant-b" />
    </ArtifactsProvider>
  </div>
);
