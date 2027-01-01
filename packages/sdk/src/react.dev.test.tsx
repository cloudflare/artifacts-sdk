import { act, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createArtifactsClient } from './client.js';
import { createArtifactsError } from './errors.js';
import { createMockArtifactsTransport } from './mock/index.js';
import {
  ArtifactsProvider,
  artifactsTags,
  useAgentContextTray,
  useArtifactsClient,
  useCodeSelection,
  useCommit,
  useCommitDiff,
  useCommits,
  useCreateRepo,
  useCreateToken,
  useDeleteRepo,
  useFile,
  useInvalidateArtifacts,
  useRefs,
  useRepo,
  useRepos,
} from './react/index.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from './transport.js';

function Description() {
  return <span data-testid="d">{useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }).data?.description ?? '…'}</span>;
}

/** The provider with one user's `fetch`, as an app that swaps users without remounting it. */
function at(fetch: typeof globalThis.fetch, sessionKey?: string, engine?: { maxRetries: number }) {
  return (
    <ArtifactsProvider config={{ baseUrl: 'https://app.test/api', fetch, engine }} sessionKey={sessionKey}>
      <Description />
    </ArtifactsProvider>
  );
}

describe('[dev] @cloudflare/artifacts/react hooks & store', () => {
  it('keeps ArtifactsClient stable across re-renders with inline config, and replaces it when the config changes', () => {
    const clients: Array<unknown> = [];
    function Probe() {
      clients.push(useArtifactsClient());
      return null;
    }

    const { rerender } = render(
      <ArtifactsProvider config={{ baseUrl: '/api/artifacts' }}>
        <Probe />
      </ArtifactsProvider>
    );
    rerender(
      <ArtifactsProvider config={{ baseUrl: '/api/artifacts' }}>
        <Probe />
      </ArtifactsProvider>
    );

    expect(clients).toHaveLength(2);
    expect(clients[0]).toBe(clients[1]);

    // An inline headers function keeps the client too.
    rerender(<ArtifactsProvider config={{ baseUrl: '/api/artifacts', headers: () => ({ 'X-Render': '1' }) }}><Probe /></ArtifactsProvider>);
    rerender(<ArtifactsProvider config={{ baseUrl: '/api/artifacts', headers: () => ({ 'X-Render': '2' }) }}><Probe /></ArtifactsProvider>);
    expect(clients.at(-1)).toBe(clients.at(-2));

    // New header values (sign-in, tenant switch) get a new client.
    rerender(
      <ArtifactsProvider config={{ baseUrl: '/api/artifacts', headers: { Authorization: 'Bearer b' } }}>
        <Probe />
      </ArtifactsProvider>
    );
    expect(clients.at(-1)).not.toBe(clients.at(-2));

    // A transport keeps its client while it is the same object.
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    rerender(<ArtifactsProvider config={{ transport }}><Probe /></ArtifactsProvider>);
    rerender(<ArtifactsProvider config={{ transport }}><Probe /></ArtifactsProvider>);
    expect(clients.at(-1)).toBe(clients.at(-2));
  });

  it('switching users: sessionKey or engine gets a new client and an empty cache; an inline fetch does not', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const seen: Array<string> = [];
    // Each user's fetch answers with their own repo description.
    const fetchAs = (user: string): typeof fetch => async (input) => {
      seen.push(user);
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/api/, '');
      const { data } = await mock.request({ method: 'GET', path });
      return Response.json({ success: true, errors: [], messages: [], result: { ...(data as object), description: user } });
    };
    const alice = fetchAs('alice');
    const bob = fetchAs('bob');
    const view = render(at(alice));
    await waitFor(() => expect(view.getByTestId('d').textContent).toBe('alice'));

    // A new fetch (an inline one is new every render) keeps the client and cache.
    view.rerender(at(bob));
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(seen).toEqual(['alice']);
    view.rerender(at(bob, 'bob'));
    await waitFor(() => expect(view.getByTestId('d').textContent).toBe('bob'));
    expect(seen).toEqual(['alice', 'bob']);

    // Same engine values: same client, cache kept.
    view.rerender(at(bob, 'bob', { maxRetries: 1 }));
    await waitFor(() => expect(seen).toHaveLength(3));
    view.rerender(at(bob, 'bob', { maxRetries: 1 }));
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(seen).toHaveLength(3);
    view.rerender(at(bob, 'carol', { maxRetries: 1 }));
    await waitFor(() => expect(seen).toHaveLength(4));
  });

  it('a shared client forgets its commits on a new session, and useInvalidateArtifacts refetches', async () => {
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    let reads = 0;
    const counting: ArtifactsTransport = {
      request(req) {
        if (req.path.includes('/commit/')) {reads++;}
        return transport.request(req);
      },
    };
    const client = createArtifactsClient({ transport: counting });
    const [head] = (await client.repo('acme-agents', 'agent-checkout-app').commits()).items;
    let user = 'alice';
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ArtifactsProvider client={client} sessionKey={user}>{children}</ArtifactsProvider>
    );
    const { result, rerender } = renderHook(
      () => ({ commit: useCommit({ namespace: 'acme-agents', repo: 'agent-checkout-app', hash: head?.hash, enabled: Boolean(head) }), invalidate: useInvalidateArtifacts() }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.commit.data).toBeDefined());
    const before = reads;
    user = 'bob';
    rerender();
    await waitFor(() => expect(result.current.commit.data).toBeDefined());
    // Bob's read went to the server, which can say no.
    expect(reads).toBe(before + 1);
    act(() => result.current.invalidate(['artifacts', 'commit', 'acme-agents']));
    await waitFor(() => expect(result.current.commit.isFetching).toBe(false));
    expect(result.current.commit.data?.hash).toBe(head?.hash);
  });

  it('a new session hides mutation results, a deleted repo forgets its diffs, and an edited config is a new client', async () => {
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    const [commit] = (await createArtifactsClient({ transport }).repo('acme-agents', 'agent-checkout-app').commits()).items;
    let user = 'alice';
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ArtifactsProvider config={{ transport }} sessionKey={user}>
        {children}
      </ArtifactsProvider>
    );
    const { result, rerender } = renderHook(
      () => ({
        diff: useCommitDiff({ namespace: 'acme-agents', repo: 'agent-checkout-app', hash: commit?.hash, enabled: Boolean(commit) }),
        token: useCreateToken({ namespace: 'acme-agents', repo: 'agent-checkout-app' }),
        remove: useDeleteRepo({ namespace: 'acme-agents' }),
      }),
      { wrapper }
    );
    await act(async () => {
      await result.current.token.mutate({ scope: 'read' });
    });
    expect(result.current.token.data?.plaintext).toBeTruthy();
    user = 'bob';
    rerender();
    expect(result.current.token.data).toBeUndefined();

    // Hash-keyed diffs go with the repo: a new repo may reuse the name.
    await waitFor(() => expect(result.current.diff.data).toBeDefined());
    await act(async () => {
      await result.current.remove.mutate('agent-checkout-app');
    });
    await waitFor(() => expect(result.current.diff.error).toMatchObject({ status: 404 }));
    expect(result.current.diff.data).toBeUndefined();

    // A config object edited in place (new URL and credential) gets a new client.
    const clients: Array<unknown> = [];
    function Client() {
      clients.push(useArtifactsClient());
      return null;
    }
    const config = { baseUrl: '/a', headers: { Authorization: 'Bearer a' } };
    const edited = render(<ArtifactsProvider config={config}><Client /></ArtifactsProvider>);
    config.baseUrl = '/b';
    config.headers.Authorization = 'Bearer b';
    edited.rerender(<ArtifactsProvider config={config}><Client /></ArtifactsProvider>);
    expect(clients.at(-1)).not.toBe(clients[0]);
  });

  it('deduplicates concurrent identical queries and invalidates on mutation', async () => {
    const base = createMockArtifactsTransport({ latencyMs: 10 });
    let repoGetCount = 0;
    const spiedTransport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        if (req.method === 'GET' && req.path === '/namespaces/acme-agents/repos/agent-checkout-app') {
          repoGetCount++;
        }
        return base.request<T>(req);
      },
    };
    const client = createArtifactsClient({ transport: spiedTransport });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ArtifactsProvider client={client}>{children}</ArtifactsProvider>
    );

    // Two sibling hooks requesting the same repo simultaneously -> 1 network request
    const { result } = renderHook(
      () => ({
        a: useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }),
        b: useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }),
        repos: useRepos({ namespace: 'acme-agents' }),
        createRepo: useCreateRepo({ namespace: 'acme-agents' }),
        deleteRepo: useDeleteRepo({ namespace: 'acme-agents' }),
      }),
      { wrapper }
    );

    await waitFor(() => {
      expect(result.current.a.data?.name).toBe('agent-checkout-app');
      expect(result.current.b.data?.name).toBe('agent-checkout-app');
      expect(result.current.repos.data?.items.length).toBe(2);
    });
    expect(repoGetCount).toBe(1);

    // Creating a repo automatically invalidates & refreshes useRepos
    await act(async () => {
      await result.current.createRepo.mutate({ name: 'fresh-agent-repo' });
    });

    await waitFor(() => {
      expect(result.current.repos.data?.items.map((r) => r.name)).toContain('fresh-agent-repo');
    });

    // Deleting a repo drops what was read for it by name.
    await act(async () => {
      await result.current.deleteRepo.mutate('agent-checkout-app');
    });
    await waitFor(() => expect(result.current.a.error).toMatchObject({ status: 404 }));

  });

  it('a refetch that answers 404 drops the data and does not fetch again on its own', async () => {
    const base = createMockArtifactsTransport({ latencyMs: 5 });
    let gets = 0;
    const transport: ArtifactsTransport = {
      request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        if (req.method === 'GET') {gets++;}
        return base.request<T>(req);
      },
    };
    const client = createArtifactsClient({ transport });
    const { result } = renderHook(() => useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }), {
      wrapper: ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>,
    });
    await waitFor(() => expect(result.current.data).toBeDefined());
    await base.request({ method: 'DELETE', path: '/namespaces/acme-agents/repos/agent-checkout-app' });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.error).toMatchObject({ status: 404 }));
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(result.current.data).toBeUndefined();
    expect(gets).toBe(2);
  });

  it('manages line selection + agent context tray with deduplication and prompt formatting', () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => ({
        sel: useCodeSelection({
          namespace: 'acme-agents',
          repo: 'agent-checkout-app',
          revision: 'abcdef1234567890',
          path,
          contents: 'line1\nline2\nline3\nline4',
        }),
        tray: useAgentContextTray(),
      }),
      { initialProps: { path: 'src/pricing.ts' }, wrapper }
    );

    act(() => {
      result.current.sel.setRange({ start: 4, end: 2 });
    });
    expect(result.current.sel.selection?.citation).toBe('src/pricing.ts:L2-L4@abcdef1');
    expect(result.current.sel.selection?.snippet).toBe('line2\nline3\nline4');

    act(() => {
      result.current.tray.add(result.current.sel.selection!);
      // Adding the same citation twice deduplicates
      result.current.tray.add(result.current.sel.selection!);
    });
    expect(result.current.tray.items).toHaveLength(1);
    // The same lines in a fork are a separate selection, removable on their own.
    const inFork = { ...result.current.sel.selection!, repo: 'agent-checkout-fork' };
    act(() => result.current.tray.add(inFork));
    expect(result.current.tray.items).toHaveLength(2);
    act(() => result.current.tray.remove(inFork));
    expect(result.current.tray.items.map((item) => item.repo)).toEqual(['agent-checkout-app']);
    expect(result.current.tray.toPromptBlock()).toContain('### src/pricing.ts:L2-L4@abcdef1');
    expect(result.current.tray.toPromptBlock()).toContain('```ts');

    // Switching files auto-clears the active line selection
    rerender({ path: 'src/worker.ts' });
    expect(result.current.sel.selection).toBeNull();
  });

  it('useCommits wires loadOlder and refetch through the store', async () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result } = renderHook(() => useCommits({ namespace: 'acme-agents', repo: 'agent-checkout-app', limit: 2 }), { wrapper });
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    expect(result.current.data?.hasMore).toBe(true);

    act(() => result.current.loadOlder());
    expect(result.current.isLoading).toBe(false);
    await waitFor(() => expect(result.current.data?.items).toHaveLength(3));
    expect(result.current.data?.hasMore).toBe(false);

    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.isFetching).toBe(false));
    expect(result.current.data?.items).toHaveLength(3);
  });

  it('keeps only the newest response: refetches and invalidations drop older requests', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    let calls = 0;
    // Each list read snapshots the data first, then answers after a delay (read-2 is the slowest).
    const transport: ArtifactsTransport = {
      async request(req) {
        if (req.method !== 'GET' || !req.path.endsWith('/repos')) {
          return mock.request(req);
        }
        const call = calls++;
        const res = await mock.request(req);
        await new Promise((resolve) => {
          setTimeout(resolve, call === 2 ? 80 : 20);
        });
        return { ...res, data: (res.data as Array<object>).map((repo) => ({ ...repo, description: `read-${call}` })) } as never;
      },
    };
    const client = createArtifactsClient({ transport });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result } = renderHook(() => ({ list: useRepos({ namespace: 'acme-agents' }), create: useCreateRepo({ namespace: 'acme-agents' }) }), { wrapper });

    // Created while the first read is in flight: that read is stale, so the list reads again.
    await act(async () => {
      await result.current.create.mutate({ name: 'created-mid-read' });
    });
    await waitFor(() => expect(result.current.list.data?.items.map((r) => r.name)).toContain('created-mid-read'));

    act(() => result.current.list.refetch()); // read-2, slow
    act(() => result.current.list.refetch()); // read-3, fast
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
    expect(result.current.list.data?.items[0]?.description).toBe('read-3');
  });

  it('aborts a read when its component unmounts, and forgets unused data after 5 minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const mock = createMockArtifactsTransport({ latencyMs: 0 });
      const signals: Array<AbortSignal | undefined> = [];
      let hold = true;
      const transport: ArtifactsTransport = {
        async request(req) {
          signals.push(req.signal);
          while (hold && !req.signal?.aborted) {
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
          }
          return mock.request(req);
        },
      };
      const client = createArtifactsClient({ transport, engine: { maxRetries: 0 } });
      const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;

      const first = renderHook(() => useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }), { wrapper });
      await waitFor(() => expect(signals).toHaveLength(1));
      first.unmount();
      expect(signals[0]?.aborted).toBe(true);

      hold = false;
      const second = renderHook(() => useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }), { wrapper });
      await waitFor(() => expect(second.result.current.data?.name).toBe('agent-checkout-app'));
      second.unmount();
      vi.advanceTimersByTime(5 * 60 * 1000);
      const third = renderHook(() => useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app' }), { wrapper });
      expect(third.result.current.data).toBeUndefined();
      await waitFor(() => expect(signals).toHaveLength(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hook option or limit it does not know is an error, not ignored (even on a warm view)', async () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const [head] = (await client.repo('acme-agents', 'agent-checkout-app').commits()).items;
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result, rerender } = renderHook(
      ({ diffOptions }: { diffOptions?: { max_files?: number } }) => ({
        repo: useRepo({ namespace: 'acme-agents', repo: 'agent-checkout-app', enabld: false } as never),
        diff: useCommitDiff({ namespace: 'acme-agents', repo: 'agent-checkout-app', hash: head?.hash, ...diffOptions }),
      }),
      { wrapper, initialProps: { diffOptions: undefined as { max_files?: number } | undefined } }
    );
    await waitFor(() => {
      expect(result.current.repo.error?.message).toContain('useRepo: unknown option `enabld`');
      expect(result.current.diff.data).toBeDefined();
    });
    // Now pass a misspelt option to the already-warm diff view: it reports 400 instead of keeping the old result.
    rerender({ diffOptions: { max_files: 0 } });
    expect(result.current.diff.data).toBeUndefined();
    expect(result.current.diff.error?.status).toBe(400);
    expect(result.current.diff.error?.message).toContain('`max_files` is now `maxFiles`');
    // Fixing the option restores the cached diff.
    rerender({ diffOptions: undefined });
    expect(result.current.diff.error).toBeNull();
    expect(result.current.diff.data).toBeDefined();
  });

  it('fetches only while enabled: enabled: false waits, a missing field or namespace is a 400, and neither sends a request', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const sent: Array<string> = [];
    const client = createArtifactsClient({ transport: { request: (req) => (sent.push(req.path), mock.request(req)) } });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result } = renderHook(
      () => ({
        waiting: useRepo({ namespace: 'acme-agents', repo: undefined, enabled: false }),
        noRef: useFile({ namespace: 'acme-agents', repo: 'agent-checkout-app', ref: undefined, path: 'README.md' }),
        noNamespace: useRepos(),
      }),
      { wrapper }
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(sent).toEqual([]);
    expect(result.current.waiting).toMatchObject({ data: undefined, error: null, isLoading: false, isFetching: false });
    expect(result.current.noRef).toMatchObject({ isLoading: false, error: { status: 400, message: 'useFile: `ref` is required; pass enabled: false to wait' } });
    expect(result.current.noNamespace.error).toMatchObject({
      status: 400,
      message: 'useRepos: `namespace` is required: pass it or set namespace on <ArtifactsProvider>, or pass enabled: false to wait',
    });
  });

  it("reads the provider's namespace when a hook names none, and the default branch on ref '' and 'HEAD'", async () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ArtifactsProvider client={client} namespace="acme-agents">{children}</ArtifactsProvider>
    );
    const { result } = renderHook(
      () => ({
        repo: useRepo({ repo: 'agent-checkout-app' }),
        emptyRef: useFile({ repo: 'agent-checkout-app', ref: '', path: 'README.md' }),
        headRef: useFile({ repo: 'agent-checkout-app', ref: 'HEAD', path: 'README.md' }),
      }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.repo.data?.name).toBe('agent-checkout-app');
      expect(result.current.emptyRef.data?.file.contents).toBeTruthy();
      expect(result.current.headRef.data?.file.contents).toBe(result.current.emptyRef.data?.file.contents);
    });
  });

  it('useFile defaults maxBytes to 4 MiB (413 over cap) and allows opting out with a bigger maxBytes; client.getFile stays uncapped', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024 + 1);
    const mock = createMockArtifactsTransport({
      latencyMs: 0,
      includeDefaultData: false,
      repos: {
        ns: { app: { commits: [{ message: 'init', files: { 'big.txt': big } }] }, crowded: { commits: [{ message: 'init', files: { 'a.txt': 'a' } }] } },
      },
    });
    const tooManyRefs = createArtifactsError('This repo has more than 20000 branches and tags; the SDK lists at most that many', 413);
    const transport: ArtifactsTransport = {
      request: (req) => (req.path.includes('/crowded/') && req.path.endsWith('/refs') ? Promise.reject(tooManyRefs) : mock.request(req)),
    };
    const client = createArtifactsClient({ transport });
    await expect(client.getFile('ns', 'app', { ref: 'HEAD', path: 'big.txt' })).resolves.toMatchObject({ size: big.length });

    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result } = renderHook(
      () => ({
        capped: useFile({ namespace: 'ns', repo: 'app', ref: 'HEAD', path: 'big.txt' }),
        optedOut: useFile({ namespace: 'ns', repo: 'app', ref: 'HEAD', path: 'big.txt', maxBytes: 8 * 1024 * 1024 }),
        refs413: useFile({ namespace: 'ns', repo: 'crowded', ref: 'HEAD', path: 'a.txt' }),
      }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.capped.error?.status).toBe(413);
      expect(result.current.capped.error?.message).toBe('useFile reads at most 4 MiB by default; pass maxBytes to read more');
      expect(result.current.optedOut.data?.size).toBe(big.length);
      // A 413 that more maxBytes cannot fix keeps its own message.
      expect(result.current.refs413.error?.message).toBe(tooManyRefs.message);
    });
  });

  it('useInvalidateArtifacts accepts { tags } and refreshes refs, commits and file for a repo together', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const hits = { refs: 0, log: 0, file: 0 };
    const transport: ArtifactsTransport = {
      request(req) {
        if (req.path.endsWith('/refs')) {hits.refs++;}
        if (req.path.endsWith('/log')) {hits.log++;}
        if (req.path.endsWith('/file')) {hits.file++;}
        return mock.request(req);
      },
    };
    const client = createArtifactsClient({ transport });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result } = renderHook(
      () => ({
        refs: useRefs({ namespace: 'acme-agents', repo: 'agent-checkout-app' }),
        commits: useCommits({ namespace: 'acme-agents', repo: 'agent-checkout-app' }),
        file: useFile({ namespace: 'acme-agents', repo: 'agent-checkout-app', ref: 'main', path: 'README.md' }),
        invalidate: useInvalidateArtifacts(),
      }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.refs.data).toBeDefined();
      expect(result.current.commits.data).toBeDefined();
      expect(result.current.file.data).toBeDefined();
    });
    const before = { ...hits };
    act(() => result.current.invalidate({ tags: [artifactsTags.repo('acme-agents', 'agent-checkout-app')] }));
    await waitFor(() => {
      expect(hits.refs).toBeGreaterThan(before.refs);
      expect(hits.log).toBeGreaterThan(before.log);
      expect(hits.file).toBeGreaterThan(before.file);
    });
  });

  it('keeps data on screen while refetching after invalidate and on same-scope param changes, and drops on scope change or delete', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const held: Array<() => void> = [];
    let holdRepos = false;
    const transport: ArtifactsTransport = {
      async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        const res = await mock.request<T>(req);
        if (holdRepos && req.method === 'GET' && req.path.endsWith('/repos')) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
          });
        }
        return res;
      },
    };
    const client = createArtifactsClient({ transport });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    const { result, rerender } = renderHook(
      ({ ns, search }: { ns: string; search?: string }) => ({
        repos: useRepos({ namespace: ns, search }),
        invalidate: useInvalidateArtifacts(),
      }),
      { wrapper, initialProps: { ns: 'acme-agents', search: undefined as string | undefined } }
    );
    await waitFor(() => expect(result.current.repos.data?.items).toHaveLength(2));

    // Invalidate keeps data while refetching (same key: isPreviousData is false).
    holdRepos = true;
    act(() => result.current.invalidate(['artifacts', 'repos', 'acme-agents']));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(result.current.repos.data?.items).toHaveLength(2);
    expect(result.current.repos.isLoading).toBe(false);
    expect(result.current.repos.isFetching).toBe(true);
    expect(result.current.repos.isPreviousData).toBe(false);
    act(() => held.shift()?.());
    await waitFor(() => expect(result.current.repos.isFetching).toBe(false));

    // Changing search in the same namespace keeps previous list while fetching (isPreviousData is true).
    rerender({ ns: 'acme-agents', search: 'checkout' });
    await waitFor(() => expect(held).toHaveLength(1));
    expect(result.current.repos.data?.items).toHaveLength(2);
    expect(result.current.repos.isLoading).toBe(false);
    expect(result.current.repos.isFetching).toBe(true);
    expect(result.current.repos.isPreviousData).toBe(true);
    act(() => held.shift()?.());
    await waitFor(() => expect(result.current.repos.data?.items).toHaveLength(1));
    expect(result.current.repos.isFetching).toBe(false);
    expect(result.current.repos.isPreviousData).toBe(false);

    // Changing namespace is a different scope: does not show the old namespace's repos.
    rerender({ ns: 'other-ns', search: undefined });
    expect(result.current.repos.data).toBeUndefined();
    expect(result.current.repos.isLoading).toBe(true);
    act(() => held.shift()?.());
  });

  it('a 503 on loadOlder or invalidate keeps data, sets error, settles renders, and lets retry append', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    let failNextLog = false;
    const transport: ArtifactsTransport = {
      request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
        if (failNextLog && req.path.endsWith('/log')) {
          failNextLog = false;
          return Promise.reject(createArtifactsError('Service Unavailable', 503));
        }
        return mock.request<T>(req);
      },
    };
    const client = createArtifactsClient({ transport, engine: { maxRetries: 0 } });
    const wrapper = ({ children }: { children: ReactNode }) => <ArtifactsProvider client={client}>{children}</ArtifactsProvider>;
    let renders = 0;
    const { result } = renderHook(
      () => {
        renders++;
        return {
          commits: useCommits({ namespace: 'acme-agents', repo: 'agent-checkout-app', limit: 1 }),
          invalidate: useInvalidateArtifacts(),
        };
      },
      { wrapper }
    );
    await waitFor(() => expect(result.current.commits.data?.items).toHaveLength(1));

    // loadOlder fails with 503: keeps rows, sets error, renders settle (no loop).
    failNextLog = true;
    const beforeLoadOlder = renders;
    act(() => result.current.commits.loadOlder());
    await waitFor(() => expect(result.current.commits.error?.status).toBe(503));
    expect(result.current.commits.data?.items).toHaveLength(1);
    expect(renders - beforeLoadOlder).toBeLessThan(10);

    // Retry appends page 2 and clears the error.
    act(() => result.current.commits.loadOlder());
    await waitFor(() => expect(result.current.commits.data?.items).toHaveLength(2));
    expect(result.current.commits.error).toBeNull();

    // Invalidate refetch fails with 503: keeps rows, sets error, renders settle.
    failNextLog = true;
    const beforeInvalidate = renders;
    act(() => result.current.invalidate({ tags: [artifactsTags.repo('acme-agents', 'agent-checkout-app')] }));
    await waitFor(() => expect(result.current.commits.error?.status).toBe(503));
    expect(result.current.commits.data?.items).toHaveLength(2);
    expect(renders - beforeInvalidate).toBeLessThan(10);
  });
});
