// @vitest-environment jsdom
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { Suspense, startTransition, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vite-plus/test';
import { createArtifactsClient } from './client.js';
import type { ArtifactsClient } from './client.js';
import { createArtifactsError } from './errors.js';
import { createMockArtifactsTransport } from './mock/index.js';
import { ArtifactsProvider, useAgentContextTray, useArtifactsClient, useArtifactsLoaders, useCodeSelection, useCommit, useCreateFromTemplate, useCreateToken, useFilePaths, useRepo, useRepos, useTree } from './react/index.js';
import type { ArtifactsProviderProps } from './react/index.js';
import type { ArtifactsTransport, TransportRequest } from './transport.js';

const NS = 'acme-agents';
const REPO = 'agent-checkout-app';

it('each managed client keeps its own fetch and headers: no request carries another user\'s', async () => {
  const mock = createMockArtifactsTransport({ latencyMs: 0 });
  const sent: Array<string> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    sent.push(`${url.host} ${new Headers(init?.headers).get('Authorization')}`);
    const { data } = await mock.request({ method: 'GET', path: url.pathname.replace(/^\/api/, '') });
    return Response.json({ success: true, errors: [], messages: [], result: data });
  };
  const clients: Array<ArtifactsClient> = [];
  function Repo() {
    clients.push(useArtifactsClient());
    useRepo({ namespace: NS, repo: REPO });
    return null;
  }
  // Inline `fetch` and `headers`, new every render, as an app writes them.
  const as = (user: string) => (
    <ArtifactsProvider config={{ baseUrl: `https://${user}.test/api`, fetch: (i, o) => fetch(i, o), headers: () => ({ Authorization: `Bearer ${user}` }) }} sessionKey={user}>
      <Repo />
    </ArtifactsProvider>
  );
  const view = render(as('alice'));
  await waitFor(() => expect(sent).toEqual(['alice.test Bearer alice']));
  view.rerender(as('bob'));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toBe('bob.test Bearer bob');
  // A late call on Alice's client (a retry, a multi-step diff) still goes out as Alice.
  await clients[0]?.getRepo(NS, REPO);
  expect(sent[2]).toBe('alice.test Bearer alice');
});

it('a shared client empties its object cache when a remount brings another user, and keeps it for the same one', async () => {
  const mock = createMockArtifactsTransport({ latencyMs: 0 });
  const [head] = (await createArtifactsClient({ transport: mock }).repo(NS, REPO).commits()).items;
  let reads = 0;
  const transport: ArtifactsTransport = {
    request(req) {
      if (req.path.includes('/commit/')) {
        reads++;
      }
      return mock.request(req);
    },
  };
  const shared = createArtifactsClient({ transport });
  function Commit() {
    return <span data-testid="c">{useCommit({ namespace: NS, repo: REPO, hash: head?.hash, enabled: Boolean(head) }).data?.hash ?? ''}</span>;
  }
  // Sign-out unmounts the provider; the next sign-in mounts a new one (or `key={user.id}` remounts it).
  const signIn = async (user: string) => {
    const view = render(<ArtifactsProvider client={shared} sessionKey={user}><Commit /></ArtifactsProvider>);
    await waitFor(() => expect(view.getByTestId('c').textContent).toBe(head?.hash));
    view.unmount();
  };
  await signIn('alice');
  expect(reads).toBe(1);
  await signIn('alice');
  expect(reads).toBe(1);
  await signIn('bob');
  expect(reads).toBe(2);
});

it("a token panel that moves to another repo shows none of the last repo's plaintext", async () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
  const { result, rerender } = renderHook(({ repo }: { repo: string }) => useCreateToken({ namespace: NS, repo }), { wrapper, initialProps: { repo: REPO } });
  await act(async () => {
    await result.current.mutate({ scope: 'write' });
  });
  expect(result.current.data?.plaintext).toBeTruthy();
  rerender({ repo: 'edge-auth-worker' });
  expect(result.current.data).toBeUndefined();
  rerender({ repo: REPO });
  expect(result.current.data).toBeUndefined();
});

it('the agent context tray and the selected lines start empty for the next session', () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  let user = 'alice';
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ArtifactsProvider client={client} sessionKey={user}>{children}</ArtifactsProvider>
  );
  const { result: lines, rerender: rerenderLines } = renderHook(
    () => useCodeSelection({ namespace: NS, repo: REPO, revision: 'a'.repeat(40), path: 'plan.md', contents: 'alice only' }),
    { wrapper }
  );
  act(() => lines.current.setRange({ start: 1, end: 1 }));
  expect(lines.current.selection?.snippet).toBe('alice only');
  const { result, rerender } = renderHook(() => useAgentContextTray(), { wrapper });
  const selection = { namespace: NS, repo: REPO, revision: 'a'.repeat(40), path: 'plan.md', startLine: 1, endLine: 1, snippet: 'alice only', citation: 'plan.md:L1@aaaaaaa' };
  act(() => result.current.add(selection));
  expect(result.current.items).toHaveLength(1);
  user = 'bob';
  rerender();
  rerenderLines();
  expect(lines.current.range).toBeNull();
  expect(result.current.items).toEqual([]);
  expect(result.current.toPromptBlock()).not.toContain('alice only');
  act(() => result.current.add({ ...selection, snippet: 'bob' }));
  expect(result.current.items.map((item) => item.snippet)).toEqual(['bob']);
});

it('a read sent before deleteRepo does not cache its answer after it', async () => {
  const mock = createMockArtifactsTransport({ latencyMs: 0 });
  const [head] = (await createArtifactsClient({ transport: mock }).repo(NS, REPO).commits()).items;
  const held: Array<() => void> = [];
  let treeReads = 0;
  const transport: ArtifactsTransport = {
    async request<T>(req: TransportRequest) {
      if (req.path.includes('/tree/')) {
        treeReads++;
        const answer = await mock.request<T>(req);
        if (treeReads === 1) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
          });
        }
        return answer;
      }
      return mock.request<T>(req);
    },
  };
  const client = createArtifactsClient({ transport });
  const late = client.getTree(NS, REPO, head?.treeHash ?? '');
  await waitFor(() => expect(held).toHaveLength(1));
  await client.deleteRepo(NS, REPO);
  held[0]?.();
  await late;
  // The repo is gone: the next read asks the server instead of answering from the cache.
  await expect(client.getTree(NS, REPO, head?.treeHash ?? '')).rejects.toMatchObject({ status: 404 });
  expect(treeReads).toBe(2);
});

it('a user switch in a transition: what the old screen reads while it is pending does not reach the new user', async () => {
  const mock = createMockArtifactsTransport({ latencyMs: 0 });
  const [, older] = (await createArtifactsClient({ transport: mock }).repo(NS, REPO).commits()).items;
  // The app's credential, set when the new screen commits; Bob may not read this repo.
  let credential = 'alice';
  const transport: ArtifactsTransport = {
    request: (req) => (credential === 'bob' ? Promise.reject(createArtifactsError('denied', 403)) : mock.request(req)),
  };
  const shared = createArtifactsClient({ transport });
  let release: (() => void) | undefined;
  const bobReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = false;
  function Gate({ user }: { user: string }) {
    if (user === 'bob' && !ready) {
      throw bobReady;
    }
    return null;
  }
  let open: ((hash: string | undefined) => void) | undefined;
  function Viewer() {
    const [hash, setHash] = useState<string>();
    // Send interactions to the mounted screen, never a suspended render.
    useLayoutEffect(() => { open = setHash; }, []);
    const commit = useCommit({ namespace: NS, repo: REPO, hash, enabled: Boolean(hash) });
    return <span data-testid="v">{commit.data?.message ?? String(commit.error?.status ?? '')}</span>;
  }
  let switchTo: ((user: string) => void) | undefined;
  function App() {
    const [user, setUser] = useState('alice');
    useLayoutEffect(() => { switchTo = (next) => startTransition(() => setUser(next)); }, []);
    return (
      <Suspense fallback={null}>
        <Gate user={user} />
        <ArtifactsProvider client={shared} sessionKey={user}>
          <Viewer />
        </ArtifactsProvider>
      </Suspense>
    );
  }
  const view = render(<App />);
  // Bob's screen suspends, so Alice's stays up and opens a commit meanwhile.
  act(() => switchTo?.('bob'));
  act(() => open?.(older?.hash));
  await waitFor(() => expect(view.getByTestId('v').textContent).toBe(older?.message));
  credential = 'bob';
  ready = true;
  await act(async () => {
    release?.();
    await bobReady;
  });
  act(() => open?.(undefined));
  act(() => open?.(older?.hash));
  await waitFor(() => expect(view.getByTestId('v').textContent).toBe('403'));
});

it('useTree and useFilePaths read folders and file paths by { ref, path } and reject unknown keys', async () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
  const { result } = renderHook(
    () => ({
      dir: useTree({ namespace: NS, repo: REPO, ref: '', path: 'src' }),
      paths: useFilePaths({ namespace: NS, repo: REPO, ref: '' }),
      bad: useTree({ namespace: NS, repo: REPO, branch: 'main' } as never),
    }),
    { wrapper }
  );
  await waitFor(() => expect(result.current.dir.data?.map((e) => e.name)).toContain('pricing.ts'));
  await waitFor(() => expect(result.current.paths.data).toContain('src/pricing.ts'));
  expect(result.current.bad.error?.status).toBe(400);
});

it('useArtifactsLoaders needs a provider, and keeps its identity until the client, session or namespace changes', async () => {
  expect(() => renderHook(() => useArtifactsLoaders())).toThrow('inside <ArtifactsProvider>');

  const sent: Array<string> = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    sent.push(String(input));
    return Response.json({ success: true, errors: [], messages: [], result: { name: REPO } });
  });
  const raw = (client: ArtifactsClient) => client.getRawFileUrl(NS, REPO, { ref: 'main', path: 'a' });
  type SourceProps = { baseUrl?: string; namespace?: string; sessionKey?: string };
  let props: SourceProps = {};
  const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider {...props}>{children}</ArtifactsProvider>;
  const { result, rerender } = renderHook(() => ({ loaders: useArtifactsLoaders(), client: useArtifactsClient() }), { wrapper });
  const first = result.current.loaders;
  expect(raw(result.current.client)).toMatch(/^\/api\/artifacts\//);
  expect('namespace' in first).toBe(false);
  rerender();
  expect(result.current.loaders).toBe(first);
  // No namespace on the provider or the call: a 400, nothing read.
  const noNamespace = { status: 400, message: 'useArtifactsLoaders: `namespace` is required: pass it or set namespace on <ArtifactsProvider>' };
  await expect(first.repo({ namespace: '', repo: REPO })).rejects.toMatchObject(noNamespace);
  await expect(first.repos({ namespaces: [], offset: 0 })).rejects.toMatchObject(noNamespace);
  // `namespace=""`, as from `selectedOrg ?? ''`, is no namespace either.
  props = { namespace: '' };
  rerender();
  await expect(result.current.loaders.repos({ namespaces: [], offset: 0 })).rejects.toMatchObject(noNamespace);
  expect(sent).toEqual([]);

  props = { namespace: 'acme' };
  rerender();
  const scoped = result.current.loaders;
  expect(scoped).not.toBe(first);
  expect(scoped.namespace).toBe('acme');
  await scoped.repo({ namespace: '', repo: REPO });
  expect(sent[0]).toContain('/acme/');
  props = { namespace: 'acme', sessionKey: 'bob' };
  rerender();
  expect(result.current.loaders).not.toBe(scoped);
  const bob = result.current.loaders;
  props = { ...props, baseUrl: '/api/custom' };
  rerender();
  expect(result.current.loaders).not.toBe(bob);
  expect(raw(result.current.client)).toMatch(/^\/api\/custom\//);
  fetchSpy.mockRestore();
});

it('useCodeSelection and useAgentContextTray need a provider; the tray takes { initial }', () => {
  expect(() => renderHook(() => useCodeSelection({ namespace: NS, repo: REPO }))).toThrow('inside <ArtifactsProvider>');
  expect(() => renderHook(() => useAgentContextTray())).toThrow('inside <ArtifactsProvider>');
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
  const selection = { namespace: NS, repo: REPO, revision: 'a'.repeat(40), path: 'plan.md', startLine: 1, endLine: 1, snippet: 'x', citation: 'plan.md:L1@aaaaaaa' };
  expect(renderHook(() => useAgentContextTray({ initial: [selection] }), { wrapper }).result.current.items).toEqual([selection]);
});

it('a hook called the old positional way says to pass one object, and reads nothing', () => {
  const request = vi.fn();
  const client = createArtifactsClient({ transport: { request } });
  const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
  const { result } = renderHook(() => useRepos('team-a' as never), { wrapper });
  expect(result.current.error).toMatchObject({ status: 400, message: "useRepos takes one object: useRepos({ namespace: 'team-a' })" });
  expect(request).not.toHaveBeenCalled();
});

it('ArtifactsProvider says which prop to drop when baseUrl repeats a client or config.baseUrl', () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
  // @ts-expect-error `client` with `baseUrl` does not typecheck either.
  const both: ArtifactsProviderProps = { client, baseUrl: '/a', children: null };
  expect(() => render(<ArtifactsProvider {...both} />)).toThrow('drop `baseUrl`');
  expect(() => render(<ArtifactsProvider config={{ baseUrl: '/a' }} baseUrl="/b">{null}</ArtifactsProvider>)).toThrow('drop one');
  silence.mockRestore();
});

it('useCreateFromTemplate labels a missing namespace as other, not url', async () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const { result } = renderHook(() => useCreateFromTemplate(), {
    wrapper: ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>,
  });
  await act(async () => {
    await result.current.mutate({ repo: 'site', template: { url: 'https://github.com/acme/starter' } }).catch(() => undefined);
  });
  expect(result.current.error).toMatchObject({ status: 400, message: expect.stringContaining('`namespace` is required') });
  expect(result.current.failure).toBe('other');
});

function LoadedRepos({ viewer }: { viewer: string }) {
  const loaders = useArtifactsLoaders();
  // Editable blocks retain the last result locally while revalidating.
  const [row] = useState({ viewer, load: loaders.repos });
  return <span>{row.viewer}</span>;
}

it('resets loader consumers synchronously on a viewer change even with identical loader arguments', () => {
  const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
  const as = (sessionKey: string | number, viewer: string) => (
    <ArtifactsProvider client={client} namespace={NS} sessionKey={sessionKey}><LoadedRepos viewer={viewer} /></ArtifactsProvider>
  );
  const view = render(as(1, 'Alice'));
  view.rerender(as(1, 'refresh'));
  expect(view.container.textContent).toBe('Alice');
  view.rerender(as('1', 'Bob'));
  expect(view.container.textContent).toBe('Bob');
  view.rerender(as(1, 'Carol'));
  expect(view.container.textContent).toBe('Carol');
  view.unmount();
});
