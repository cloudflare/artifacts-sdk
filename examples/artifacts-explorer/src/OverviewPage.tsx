import { Button, ClipboardText, LayerCard } from '@cloudflare/kumo';
import { useState } from 'react';
import { ArrowRightIcon, CheckIcon, CopyIcon, PlayIcon } from '@phosphor-icons/react';
import { AppHeader } from './Chrome';
import type { ChromeProps } from './Chrome';
import { href } from './routes';
import type { Route } from './routes';

const INSTALL_CMD = 'pnpm add @cloudflare/artifacts @cloudflare/kumo @pierre/diffs @pierre/trees';

const WIRING_SNIPPET = `import { createArtifactsClient } from '@cloudflare/artifacts';
import { ArtifactsProvider } from '@cloudflare/artifacts/react';

const client = createArtifactsClient({ mode: 'proxy', baseUrl: '/api/artifacts' });

export function App() {
  return (
    <ArtifactsProvider client={client}>
      {/* Browse trees with @pierre/trees, render code and diffs with @pierre/diffs */}
    </ArtifactsProvider>
  );
}`;

const DEMO = { namespace: 'acme-agents', repo: 'agent-checkout-app' };

const ENTRYPOINTS: ReadonlyArray<{ to: Route; label: string; description: string }> = [
  { to: { page: 'repos' }, label: 'Repositories', description: 'Every repository with its latest commit and branch, and templates to start from.' },
  { to: { page: 'code', ...DEMO }, label: 'Code and agent context', description: 'File tree, highlighted source, Markdown and SVG preview, line citations.' },
  { to: { page: 'commits', ...DEMO }, label: 'Diffs', description: 'Commit history with per-commit stats and Load older. Click a row for its diff.' },
  { to: { page: 'compare', ...DEMO }, label: 'Compare', description: 'Split or unified diff of a branch against the default branch.' },
  { to: { page: 'settings', ...DEMO }, label: 'Settings', description: 'Clone command, scoped tokens, fork and delete.' },
];

const TEST_STEPS = [
  'Open Code and press / to search the file tree. Esc closes it.',
  'Drag across line numbers in a file, then click "Add to agent context".',
  'Open a commit from Diffs, flip Split and Unified, and click a file in the sidebar to focus it.',
  'In Settings, create a read or write token (the clone command fills in), revoke it, or fork the repository.',
] as const;

export function OverviewPage({ chrome }: { chrome: ChromeProps }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex h-dvh flex-col bg-kumo-recessed">
      <AppHeader
        chrome={chrome}
        crumbs={
          <>
            <Button variant="ghost" size="sm" onClick={() => (window.location.hash = href({ page: 'repos' }).slice(1))}>
              Artifacts
            </Button>
            <span aria-hidden="true" className="text-kumo-subtle select-none">
              /
            </span>
            <span className="px-1 font-semibold text-kumo-default">Docs</span>
          </>
        }
      />
      <main className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-10">
          <div>
            <h1 className="m-0 text-2xl font-semibold text-kumo-default">Artifacts Explorer</h1>
            <p className="mt-2 mb-0 text-sm leading-relaxed text-kumo-subtle">
              A reference repository viewer for Cloudflare Artifacts, built with{' '}
              <code className="font-mono text-kumo-default">@cloudflare/artifacts</code>,{' '}
              <code className="font-mono text-kumo-default">@cloudflare/kumo</code>,{' '}
              <code className="font-mono text-kumo-default">@pierre/trees</code> and{' '}
              <code className="font-mono text-kumo-default">@pierre/diffs</code>. Use it to build agent dashboards, code browsers for generated apps, or Git portals,
              without sending Cloudflare API credentials to the browser.
            </p>
          </div>

          <LayerCard>
            <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="m-0 font-mono text-xs font-medium text-kumo-default">agent-checkout-app</p>
                <p className="mt-0.5 mb-0 text-xs text-kumo-subtle">Sample data in the browser. Switch to a live proxy from the header.</p>
              </div>
              <Button
                variant="primary"
                size="sm"
                icon={<PlayIcon />}
                onClick={() => (window.location.hash = href({ page: 'code', ...DEMO }).slice(1))}
              >
                Open repository
              </Button>
            </LayerCard.Secondary>
            <LayerCard.Primary className="p-0">
              <ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
                {ENTRYPOINTS.map((item) => (
                  <li key={item.label}>
                    <a
                      href={href(item.to)}
                      className="group flex items-center justify-between gap-4 px-4 py-2.5 no-underline hover:bg-kumo-tint focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-kumo-default">{item.label}</div>
                        <div className="truncate text-xs text-kumo-subtle">{item.description}</div>
                      </div>
                      <ArrowRightIcon className="size-3.5 shrink-0 text-kumo-subtle transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
                    </a>
                  </li>
                ))}
              </ul>
            </LayerCard.Primary>
          </LayerCard>

          <section className="flex flex-col gap-3">
            <h2 className="m-0 text-sm font-semibold text-kumo-default">Install</h2>
            <ClipboardText text={INSTALL_CMD} size="sm" />
            <LayerCard>
              <LayerCard.Secondary className="flex items-center justify-between py-1.5">
                <span className="font-mono text-xs text-kumo-subtle">src/App.tsx</span>
                <Button
                  variant="ghost"
                  size="xs"
                  icon={copied ? <CheckIcon /> : <CopyIcon />}
                  onClick={() =>
                    void navigator.clipboard.writeText(WIRING_SNIPPET).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    })
                  }
                >
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </LayerCard.Secondary>
              <LayerCard.Primary className="p-0">
                <pre className="m-0 overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-kumo-default">
                  <code>{WIRING_SNIPPET}</code>
                </pre>
              </LayerCard.Primary>
            </LayerCard>
          </section>

          <section className="flex flex-col gap-2.5">
            <h2 className="m-0 text-sm font-semibold text-kumo-default">Try it</h2>
            <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-4 text-sm text-kumo-subtle">
              {TEST_STEPS.map((step) => (
                <li key={step} className="leading-relaxed">
                  {step}
                </li>
              ))}
            </ol>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-xs text-kumo-subtle">Run locally:</span>
              <ClipboardText text="pnpm dev" size="sm" />
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
