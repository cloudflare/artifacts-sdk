import { useMemo, useState } from 'react';
import { Button, Surface, Text } from '@cloudflare/kumo';
import { ArtifactsProvider, useFile } from '@cloudflare/artifacts/react';
import { createArtifactsClient } from '@cloudflare/artifacts';
import { mount } from '../../shared/mount';
import { QueryGate } from '../../shared/QueryGate';

const NAMESPACE = 'tenant-a';
const REPO = 'storefront';
const params = new URLSearchParams(location.search);
const fault = params.get('fault') ?? 'flaky';
const run = crypto.randomUUID();

/** Latency for the next request; set right before each click to stage out-of-order responses. */
const network = { latencyMs: 0 };

const client = createArtifactsClient({
  baseUrl: '/api/artifacts',
  headers: () => ({
    'X-Demo-User': 'alice',
    'x-fault': fault,
    'x-fault-run': run,
    'x-latency-ms': String(network.latencyMs),
  }),
});

const FILES = [
  { path: 'src/generated/catalog.ts', latencyMs: 900, label: 'Slow file' },
  { path: 'README.md', latencyMs: 0, label: 'Fast file' },
] as const;

function Viewer({ path }: { path: string }) {
  const file = useFile({ namespace: NAMESPACE, repo: REPO, ref: 'main', path });
  return (
    <QueryGate query={file}>
      <div data-testid="shown-file" data-path={file.data?.path}>
        <pre className="max-h-64 overflow-auto text-xs">{file.data?.file.contents.slice(0, 400)}</pre>
      </div>
    </QueryGate>
  );
}

function App() {
  const [path, setPath] = useState<string | null>(null);
  const [mounted, setMounted] = useState(true);
  const files = useMemo(() => FILES, []);
  return (
    <div className="flex min-h-screen flex-col gap-3 p-4">
      <Text variant="heading3" as="h1">Flaky network ({fault})</Text>
      <div className="flex gap-2">
        {files.map((f) => (
          <Button
            key={f.path}
            size="sm"
            variant={path === f.path ? 'primary' : 'secondary'}
            onClick={() => {
              network.latencyMs = f.latencyMs;
              setPath(f.path);
            }}
          >
            {f.label}
          </Button>
        ))}
        <Button size="sm" variant="ghost" onClick={() => setMounted((m) => !m)}>
          {mounted ? 'Unmount viewer' : 'Mount viewer'}
        </Button>
      </div>
      <Surface className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
        {mounted && path ? <Viewer path={path} /> : <Text variant="secondary">No file open</Text>}
      </Surface>
    </div>
  );
}

mount(
  <ArtifactsProvider client={client}>
    <App />
  </ArtifactsProvider>
);
