import { ArtifactsProvider, useArtifactsLoaders } from '@cloudflare/artifacts/react';
import { CloudflareLogo, Text } from '@cloudflare/kumo';
// Installed with `kumo add Artifacts` from @cloudflare/kumo 2.22.0.
import { Artifacts } from './components/kumo/artifacts/artifacts';
import { NAMESPACE } from './namespace';

// `vite --mode mock` keeps the sample data in the bundle; every other build leaves it out.
const mock = import.meta.env.MODE === 'mock' ? (await import('./mock')).mock : undefined;

function Repos() {
  return <Artifacts {...useArtifactsLoaders()} />;
}

export function App() {
  return (
    <div className="flex min-h-dvh flex-col bg-kumo-canvas">
      <header className="flex items-center gap-3 border-b border-kumo-hairline px-6 py-3">
        <CloudflareLogo className="h-5 w-auto" />
        <Text bold>Artifacts Starter</Text>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
        {mock ? (
          <ArtifactsProvider config={{ transport: mock.transport }} namespace={mock.namespace}>
            <Repos />
          </ArtifactsProvider>
        ) : (
          <ArtifactsProvider baseUrl="/api/artifacts" namespace={NAMESPACE}>
            <Repos />
          </ArtifactsProvider>
        )}
      </main>
    </div>
  );
}
