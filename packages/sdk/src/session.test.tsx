// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it } from 'vite-plus/test';
import { everyRoute } from './authorize.test-helpers.js';
import { createArtifactsClient } from './client.js';
import { createMockArtifactsTransport } from './mock/index.js';
import { ArtifactsProvider, useCommit, useCreateToken, useInvalidateArtifacts, useRepos } from './react/index.js';
import { createArtifactsHandler } from './server/index.js';

const APP = 'https://app.example.com';
const BASE = `${APP}/api/artifacts`;
/** Session cookie value → user, as the app's own session store would answer. */
const SESSIONS = new Map([['s-alice', 'alice'], ['s-bob', 'bob']]);
const OWN_REPO = new Map([['alice', 'alice-app'], ['bob', 'bob-app']]);

function sessionUser(request: Request): string | undefined {
  const cookie = request.headers.get('cookie') ?? '';
  const id = /(?:^|;\s*)session=([^;]+)/.exec(cookie)?.[1];
  return id ? SESSIONS.get(id) : undefined;
}

/**
 * M-4 end to end: two users signed in by a session cookie, one browser, one
 * shared client, the real handler and the React hooks over the mock backend.
 */
it('two cookie-signed-in users: no data crosses a user switch, cross-site writes are refused, nothing is cached', async () => {
  const mock = createMockArtifactsTransport({
    latencyMs: 0,
    includeDefaultData: false,
    repos: {
      team: {
        'alice-app': { commits: [{ message: 'alice: secret plan', files: { 'plan.md': 'alice only' } }] },
        'bob-app': { commits: [{ message: 'bob: hello', files: { 'readme.md': 'bob' } }] },
      },
    },
  });
  const [aliceHead] = (await createArtifactsClient({ transport: mock }).repo('team', 'alice-app').commits()).items;
  const authorized: Array<string> = [];
  const handler = createArtifactsHandler({
    transport: mock,
    basePath: '/api/artifacts',
    authorize: everyRoute((request, route) => {
      const user = sessionUser(request);
      authorized.push(`${user}:${route.method} ${route.resource}`);
      if (!user) {
        return { allowed: false, status: 401, message: 'Sign in' };
      }
      return !route.repo || route.repo === OWN_REPO.get(user);
    }),
    filterRepos: (request, repos) => repos.filter((repo) => repo.name === OWN_REPO.get(sessionUser(request) ?? '')),
  });

  // The browser: the session cookie rides on every same-origin request, as
  // with `credentials: 'same-origin'`. A held response was sent with the cookie
  // of the moment and arrives later.
  const jar = { cookie: 'session=s-alice' };
  const seen: Array<{ user: string | undefined; path: string; status: number; cacheControl: string | null }> = [];
  const held: Array<() => void> = [];
  let holdNext: ((path: string) => boolean) | undefined;
  const browserFetch: typeof fetch = async (input, init) => {
    // jsdom's AbortSignal is not Node's, so the cancel signal stays behind.
    const { signal: _signal, ...rest } = init ?? {};
    const headers = new Headers(rest.headers);
    headers.set('Cookie', jar.cookie);
    headers.set('Sec-Fetch-Site', 'same-origin');
    if (rest.method && rest.method !== 'GET') {
      headers.set('Origin', APP);
    }
    const request = new Request(String(input), { ...rest, headers });
    const path = new URL(request.url).pathname;
    const response = await handler(request);
    seen.push({ user: sessionUser(request), path, status: response.status, cacheControl: response.headers.get('Cache-Control') });
    if (holdNext?.(path)) {
      holdNext = undefined;
      await new Promise<void>((resolve) => {
        held.push(resolve);
      });
    }
    return response;
  };
  const client = createArtifactsClient({ baseUrl: BASE, fetch: browserFetch });

  let sessionKey = 'alice';
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ArtifactsProvider client={client} sessionKey={sessionKey}>{children}</ArtifactsProvider>
  );
  const { result, rerender } = renderHook(
    () => ({
      repos: useRepos({ namespace: 'team' }),
      commit: useCommit({ namespace: 'team', repo: 'alice-app', hash: aliceHead?.hash, enabled: Boolean(aliceHead) }),
      token: useCreateToken({ namespace: 'team', repo: 'alice-app' }),
      invalidate: useInvalidateArtifacts(),
    }),
    { wrapper }
  );

  // Alice sees her repo list (trimmed by filterRepos) and her commit, and mints a token.
  await waitFor(() => expect(result.current.repos.data?.items.map((r) => r.name)).toEqual(['alice-app']));
  await waitFor(() => expect(result.current.commit.data?.message).toBe('alice: secret plan'));
  await act(async () => {
    await result.current.token.mutate({ scope: 'read' });
  });
  expect(result.current.token.data?.plaintext).toBeTruthy();

  // Two of Alice's requests are still in flight when she signs out: a second
  // token, and a tree read that fills the shared client's object cache.
  holdNext = (path) => path.endsWith('/tokens');
  let lateToken: Promise<unknown> = Promise.resolve();
  act(() => {
    lateToken = result.current.token.mutate({ scope: 'read' }).catch(() => undefined);
  });
  await waitFor(() => expect(held).toHaveLength(1));
  holdNext = (path) => path.includes('/tree/');
  const lateTree = client.repo('team', 'alice-app').tree(aliceHead?.treeHash ?? '').catch(() => undefined);
  await waitFor(() => expect(held).toHaveLength(2));

  // Bob signs in on the same browser: new cookie, new sessionKey, same client.
  jar.cookie = 'session=s-bob';
  sessionKey = 'bob';
  rerender();
  // At once, before any request: none of Alice's data.
  expect(result.current.repos.data).toBeUndefined();
  expect(result.current.commit.data).toBeUndefined();
  expect(result.current.token.data).toBeUndefined();
  await waitFor(() => expect(result.current.repos.data?.items.map((r) => r.name)).toEqual(['bob-app']));
  // Bob's commit read went to the server, which refused it.
  await waitFor(() => expect(result.current.commit.error?.status).toBe(403));
  expect(seen.flatMap((s) => (s.user === 'bob' && s.path.includes('/commit/') ? [s.status] : []))).toEqual([403]);

  // Alice's late answers land now. Neither reaches Bob.
  for (const release of held) {
    release();
  }
  await act(async () => {
    await Promise.all([lateToken, lateTree]);
  });
  expect(result.current.token.data).toBeUndefined();
  // Alice's tree is not in the shared cache for Bob: his read asks the server.
  await expect(client.repo('team', 'alice-app').tree(aliceHead?.treeHash ?? '')).rejects.toMatchObject({ status: 403 });
  act(() => result.current.invalidate(['artifacts', 'commit', 'team']));
  await waitFor(() => expect(seen.filter((s) => s.user === 'bob' && s.path.includes('/commit/'))).toHaveLength(2));
  await waitFor(() => expect(result.current.commit.error?.status).toBe(403));
  expect(result.current.commit.data).toBeUndefined();

  // Every response, refusals included, is private and never stored.
  expect(seen.length).toBeGreaterThan(5);
  expect(new Set(seen.map((s) => s.cacheControl))).toEqual(new Set(['private, no-store']));

  // Another site posts with Bob's cookie (it rides along when SameSite=None,
  // and from a sibling subdomain with Lax or Strict). Refused before authorize.
  authorized.length = 0;
  const forged = (method: string, path: string, headers: Record<string, string>) =>
    handler(new Request(`${BASE}/namespaces/team/${path}`, {
      method,
      headers: { Cookie: jar.cookie, ...headers },
      body: method === 'POST' ? JSON.stringify({ repo: 'bob-app', scope: 'write', ttl: 3600, name: 'evil' }) : undefined,
    }));
  const json = { 'Content-Type': 'application/json' };
  const refusals = [
    // A plain HTML form can only send text/plain, form or multipart bodies.
    await forged('POST', 'tokens', { 'Content-Type': 'text/plain', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }),
    await forged('POST', 'tokens', { ...json, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }),
    await forged('POST', 'repos', { ...json, 'Sec-Fetch-Site': 'cross-site' }),
    await forged('POST', 'tokens', { ...json, Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'same-site' }),
    await forged('DELETE', 'repos/bob-app', { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }),
  ];
  expect(refusals.map((r) => r.status)).toEqual([415, 403, 403, 403, 403]);
  expect(refusals.every((r) => r.headers.get('Cache-Control') === 'private, no-store')).toBe(true);
  expect(authorized).toEqual([]);
  expect((await createArtifactsClient({ transport: mock }).listRepos('team')).items.map((r) => r.name).sort()).toEqual(['alice-app', 'bob-app']);
  // Bob's own write from the app's origin still works.
  await expect(client.createToken('team', { repo: 'bob-app', scope: 'read' })).resolves.toMatchObject({ scope: 'read' });
});
