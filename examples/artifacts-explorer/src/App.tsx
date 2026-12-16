import { useEffect, useMemo, useState } from 'react';
import { createArtifactsClient, createProxyTransport } from '@cloudflare/artifacts';
import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';
import { ArtifactsProvider } from '@cloudflare/artifacts/react';
import type { ChromeProps } from './Chrome';
import { templateHosts, templates } from './config';
import { mockImportSources, withProductionLikeImports } from './demoImports';
import { withDemoTokens } from './demoTokens';
import { mockRepos } from './mockHistory';
import type { ConnectionMode } from './lib';
import { moreNamespaces, sampleRepos } from './mockData';
import { OverviewPage } from './OverviewPage';
import { RepoLayout } from './RepoLayout';
import { RepoListPage } from './RepoListPage';
import { href, parseRoute } from './routes';

function useRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  // Rewrite old and empty hashes to the canonical form, so the address bar is shareable.
  useEffect(() => {
    const canonical = href(route);
    if (window.location.hash !== canonical) {window.history.replaceState(null, '', canonical);}
  }, [route]);
  return route;
}

export function App() {
  const route = useRoute();
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('mock');
  const [proxyUrl, setProxyUrl] = useState('/api/artifacts');

  const client = useMemo(
    () =>
      connectionMode === 'proxy'
        ? createArtifactsClient({ transport: withDemoTokens(createProxyTransport({ baseUrl: proxyUrl })) })
        : createArtifactsClient({
            transport: withDemoTokens(
              withProductionLikeImports(
                createMockArtifactsTransport({
                  importDelayMs: 1500,
                  importSources: mockImportSources(templates),
                  repos: { 'acme-agents': { ...sampleRepos['acme-agents'], ...mockRepos['acme-agents'] }, ...moreNamespaces },
                }),
                new URLSearchParams(window.location.search).get('fault')
              )
            ),
            engine: { allowTemplateUrl: { hosts: templateHosts } },
          }),
    [connectionMode, proxyUrl]
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-mode', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const chrome: ChromeProps = {
    dark,
    onToggleDark: () => setDark((d) => !d),
    connectionMode,
    proxyUrl,
    onChangeConnection: (mode, url) => {
      setConnectionMode(mode);
      setProxyUrl(url);
    },
  };

  return (
    // Keyed by source, so switching remounts everything: no token, tray or form
    // state from the last source shows next to the new one.
    <ArtifactsProvider key={`${connectionMode}:${proxyUrl}`} client={client}>
      {route.page === 'overview' ? (
        <OverviewPage chrome={chrome} />
      ) : route.page === 'repos' ? (
        <RepoListPage chrome={chrome} namespaces={route.namespaces} />
      ) : (
        <RepoLayout key={`${route.namespace}/${route.repo}`} route={route} chrome={chrome} />
      )}
    </ArtifactsProvider>
  );
}
