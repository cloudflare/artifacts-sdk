// Security hardening: each test pins one fix, against the exact input that broke it.
import { describe, expect, expectTypeOf, it, vi } from 'vite-plus/test';
import { allowAll, everyRoute } from './authorize.test-helpers.js';
import type { ArtifactsWorkerBinding, ArtifactsWorkerRepo } from './binding.js';
import { createArtifactsClient } from './client.js';
import { createArtifactsError } from './errors.js';
import { createMockArtifactsTransport } from './mock/index.js';
import { createArtifactsHandler, createCloudflareTransport, handleArtifacts } from './server/index.js';
import type { ArtifactsTransport, AuthorizeRules, ParsedArtifactsRoute } from './server/index.js';
import { createProxyTransport, createTokenTransport } from './transport.js';
import type { TransportRequest, TransportResponse } from './transport.js';

const json = { 'Content-Type': 'application/json' };

/** A transport that logs each request's path and body, and answers `data`. */
function logging(sent: Array<string>, data: unknown): ArtifactsTransport {
  return {
    request: async <T>(req: TransportRequest) => {
      sent.push(`${req.path} ${JSON.stringify(req.body)}`);
      return { data: data as T };
    },
  };
}

/** A transport that answers `data` with these response fields. */
function answering(data: unknown, fields: Omit<TransportResponse, 'data'>): ArtifactsTransport {
  return { request: async <T>() => ({ ...fields, data: data as T }) };
}

function viaProxy(handler: (request: Request) => Promise<Response>) {
  return createArtifactsClient({
    transport: createProxyTransport({ baseUrl: 'https://x.test', fetch: (input, init) => handler(new Request(input, init)) }),
    engine: { maxRetries: 0 },
  });
}

describe('proxy write bodies', () => {
  it('forwards only the exact fields authorize and the checks read, the ttl authorize saw, and the query parameters the route takes', async () => {
    const forwarded: Array<string> = [];
    const queries: Array<string> = [];
    const api = createArtifactsHandler({
      accountId: 'a',
      apiToken: 't',
      maxTokenTtlSeconds: 86_400,
      authorize: everyRoute((_request, route) => route.repo === 'mine' && route.tokenScope !== 'write'),
      fetch: async (input, init) => {
        queries.push(new URL(String(input)).search);
        forwarded.push(String(init?.body));
        return Response.json({ success: true, errors: [], messages: [], result: {} });
      },
    });
    const post = (path: string, body: string) =>
      api(new Request(`https://x.test/namespaces/ns/${path}`, { method: 'POST', headers: json, body }));
    // A decoder that ignores case (or folds `ſ` to `s`) would read the second spelling.
    expect((await post('tokens', '{"repo":"mine","Repo":"victim","scope":"read","ſcope":"write","SCOPE":"write","TTL":31536000}')).status).toBe(201);
    expect(JSON.parse(forwarded.at(-1) ?? '')).toEqual({ repo: 'mine', scope: 'read', ttl: 86_400 });
    expect((await post('repos/mine/fork', '{"name":"mine","Name":"victim"}')).status).toBe(201);
    expect(forwarded.at(-1)).toBe('{"name":"mine"}');
    expect((await post('tokens', '["repo","mine"]')).status).toBe(400);
    // Only the query parameters the route takes go on: none on a POST.
    expect((await post('tokens?repo=victim&scope=write', '{"repo":"mine","scope":"read","ttl":600}')).status).toBe(201);
    expect((await api(new Request('https://x.test/namespaces/ns/repos/mine/log?ref=main&limit=1&force=1'))).status).toBe(200);
    expect(queries.slice(-2)).toEqual(['', '?ref=main&limit=1']);
  });

  it('a binding gets the ttl authorize saw, not its own default', async () => {
    const createToken = vi.fn(async () => ({ id: 't', plaintext: 'p', scope: 'read' as const, expiresAt: '' }));
    const repo: Partial<ArtifactsWorkerRepo> = { createToken };
    const binding: Partial<ArtifactsWorkerBinding> = { get: async () => repo as ArtifactsWorkerRepo };
    const handler = createArtifactsHandler({
      namespaces: { ns: binding as ArtifactsWorkerBinding },
      maxTokenTtlSeconds: 86_400,
      authorize: allowAll,
    });
    const res = await handler(new Request('https://x.test/namespaces/ns/tokens', { method: 'POST', headers: json, body: '{"repo":"app","scope":"read"}' }));
    expect(res.status).toBe(201);
    expect(createToken).toHaveBeenCalledWith('read', 86_400);
  });
  it('authorize sees the exact body the upstream gets, in both modes; a field of the wrong type is a 400; changing route changes nothing sent', async () => {
    const sent: Array<string> = [];
    const seen: Array<string> = [];
    const common = {
      allowImport: true,
      authorize: everyRoute(async (request: Request, route: ParsedArtifactsRoute) => {
        seen.push(`${JSON.stringify(route.body)} ${JSON.stringify(await request.json())}`);
        if (route.resource === 'fork') {
          expectTypeOf(route.body?.read_only).toEqualTypeOf<boolean | undefined>();
          // @ts-expect-error -- `body` keeps the wire names, so a check on `readOnly` cannot compile and never fire.
          expect(route.body?.readOnly).toBeUndefined();
        }
        route.subpath = '/namespaces/other/repos/x';
        return true;
      }),
    };
    const rest = createArtifactsHandler({
      ...common,
      accountId: 'a',
      apiToken: 't',
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(`${new URL(String(input)).pathname.replace('/client/v4/accounts/a/artifacts', '')} ${String(init?.body)}`);
        return Response.json({ success: true, errors: [], messages: [], result: {} });
      },
    });
    const viaTransport = createArtifactsHandler({
      ...common,
      transport: logging(sent, {}),
    });
    const writes: Array<[string, object]> = [
      ['repos', { name: 'app2', description: null, read_only: true }],
      ['repos/app/fork', { name: 'app3', default_branch_only: true }],
      ['tokens', { repo: 'app', scope: 'read', ttl: 600 }],
      ['repos/app4/import', { url: 'https://github.com/a/b', depth: 1 }],
    ];
    for (const handler of [rest, viaTransport]) {
      for (const [path, body] of writes) {
        sent.length = 0;
        seen.length = 0;
        const res = await handler(new Request(`https://x.test/namespaces/ns/${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) }));
        // Every successful write answers 201, as REST does, also when the upstream said 200.
        expect(res.status).toBe(201);
        expect(seen).toEqual([`${JSON.stringify(body)} ${JSON.stringify(body)}`]);
        expect(sent).toEqual([`/namespaces/ns/${path} ${JSON.stringify(body)}`]);
      }
      sent.length = 0;
      const badBodies = [
        ['repos', '{"name":"app2","read_only":"true"}'],
        ['repos/app4/import', '{"url":["https://evil.example/x"]}'],
        ['tokens', '{"repo":"app","scope":"read","ttl":"600"}'],
        ['repos/app4/import', '{"url":"https://github.com/a/b","depth":-1e400}'],
      ];
      for (const [path, body] of badBodies) {
        const res = await handler(new Request(`https://x.test/namespaces/ns/${path}`, { method: 'POST', headers: json, body }));
        expect(res.status).toBe(400);
        expect((await res.json()).errors[0].code).toBe(10_100);
      }
      expect(sent).toEqual([]);
    }
  });

  it('a byte answer keeps its ETag, Last-Modified and Content-Disposition, from REST and from a transport; a value Headers refuses is a 500 error', async () => {
    const meta = { etag: '"abc"', lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT', contentDisposition: 'attachment; filename="a.png"' };
    const rest = createArtifactsHandler({
      accountId: 'a',
      apiToken: 't',
      authorize: allowAll,
      fetch: async () => new Response('png', { headers: { 'Content-Type': 'image/png', ETag: meta.etag, 'Last-Modified': meta.lastModified, 'Content-Disposition': meta.contentDisposition } }),
    });
    const viaTransport = createArtifactsHandler({
      authorize: allowAll,
      transport: answering(new TextEncoder().encode('png'), { contentType: 'image/png', ...meta }),
    });
    for (const handler of [rest, viaTransport]) {
      const res = await handler(new Request('https://x.test/namespaces/ns/repos/app/raw/main/a.png'));
      expect([res.headers.get('etag'), res.headers.get('last-modified'), res.headers.get('content-disposition'), await res.text()]).toEqual([meta.etag, meta.lastModified, meta.contentDisposition, 'png']);
    }
    const badHeader = createArtifactsHandler({ authorize: allowAll, transport: answering(new Uint8Array(1), { etag: 'a\r\nSet-Cookie: x=y' }) });
    const res = await badHeader(new Request('https://x.test/namespaces/ns/repos/app/raw/main/a.png'));
    expect([res.status, res.headers.get('cache-control'), res.headers.get('set-cookie')]).toEqual([500, 'private, no-store', null]);
  });
});

/** A REST stub: `app` owns token `mine`; every request is logged as `METHOD path`. */
function restStub(tokens: Record<string, Array<{ id: string; state: string }>> = { active: [{ id: 'mine', state: 'active' }] }) {
  const sent: Array<string> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push(`${init?.method ?? 'GET'} ${url.pathname.replace('/client/v4/accounts/a/artifacts', '')}`);
    if (url.pathname.endsWith('/info/refs')) {
      return new Response('0000');
    }
    if (url.pathname.endsWith('/refs')) {
      return new Response('404 Not Found', { status: 404 });
    }
    const state = url.searchParams.get('state');
    const result = state ? (tokens[state] ?? []) : { id: 'x', remote: 'https://git.example/ns/app', plaintext: 'p', expires_at: new Date(Date.now() + 60_000).toISOString() };
    return Response.json({ success: true, errors: [], messages: [], result });
  });
  return { sent, fetch };
}

describe('route spelling', () => {
  it('an encoded route keyword is the same route: a revoke is checked against the repo, and REST gets one spelling', async () => {
    const { sent, fetch } = restStub();
    const proxy = createArtifactsHandler({ accountId: 'a', apiToken: 't', fetch, authorize: allowAll });
    const res = await proxy(new Request('https://x.test/namespaces/ns/%74okens/other-repos-token?repo=app', { method: 'DELETE' }));
    expect(res.status).toBe(404);
    expect(sent.filter((line) => line.startsWith('DELETE'))).toEqual([]);
    const transport = createCloudflareTransport({ accountId: 'a', apiToken: 't', fetch });
    await expect(transport.request({ method: 'DELETE', path: '/namespaces/ns/%74okens/other-repos-token', query: { repo: 'app' } })).rejects.toMatchObject({ status: 404 });
    expect(sent.filter((line) => line.startsWith('DELETE'))).toEqual([]);
    await transport.request({ method: 'DELETE', path: '/namespaces/ns/%74okens/mine', query: { repo: 'app' } });
    expect(sent.at(-1)).toBe('DELETE /namespaces/ns/tokens/mine');
  });

  it('spellings of one repo share its refs read token, from the transport and through the proxy', async () => {
    const { sent, fetch } = restStub();
    const transport = createCloudflareTransport({ accountId: 'a', apiToken: 't', fetch });
    await transport.request({ method: 'GET', path: '/namespaces/ns/repos/app/_sdk/refs' });
    await transport.request({ method: 'GET', path: '/namespaces/ns/repos/%61pp/_sdk/refs' });
    expect(sent.filter((line) => line === 'POST /namespaces/ns/tokens')).toHaveLength(1);
    // The proxy has its own transport, so its own one token.
    sent.length = 0;
    const proxy = createArtifactsHandler({ accountId: 'a', apiToken: 't', fetch, authorize: everyRoute((_request, route) => route.repo === 'app') });
    for (const spelling of ['%61%70p', 'a%70%70']) {
      expect((await proxy(new Request(`https://x.test/namespaces/ns/repos/${spelling}/_sdk/refs`))).status).toBe(200);
    }
    expect(sent.filter((line) => line === 'POST /namespaces/ns/tokens')).toHaveLength(1);
  });

  it('authorize gets a file\'s ref and path in the one spelling sent on, from raw and file, and a folder\'s from paths', async () => {
    const seen: Array<string> = [];
    const proxy = createArtifactsHandler({
      authorize: everyRoute((_request, route) => (seen.push(`${route.ref} ${route.filePath}`), true)),
      transport: { request: async <T>(req: TransportRequest) => (seen.push(`${req.path} ${JSON.stringify(req.query)}`), { data: new Uint8Array() as T }) },
    });
    await proxy(new Request('https://x.test/namespaces/ns/repos/app/file?ref=main&path=/src//a.ts'));
    await proxy(new Request('https://x.test/namespaces/ns/repos/app/raw/feature%2Fx/src/a.ts'));
    expect(seen).toEqual([
      'main src/a.ts',
      '/namespaces/ns/repos/app/file {"ref":"main","path":"src/a.ts"}',
      'feature/x src/a.ts',
      '/namespaces/ns/repos/app/raw/feature%2Fx/src/a.ts {}',
    ]);
    await proxy(new Request('https://x.test/namespaces/ns/repos/app/_sdk/paths?ref=main&path=/src//'));
    expect(seen[4]).toBe('main src');
  });

  it('a revoke the active list missed is sent when the full list says the token is active', async () => {
    const { sent, fetch } = restStub({ active: [], all: [{ id: 'mine', state: 'active' }] });
    const transport = createCloudflareTransport({ accountId: 'a', apiToken: 't', fetch });
    await transport.request({ method: 'DELETE', path: '/namespaces/ns/tokens/mine', query: { repo: 'app' } });
    expect(sent.at(-1)).toBe('DELETE /namespaces/ns/tokens/mine');
  });
});

describe('request paths', () => {
  it('a path cannot change the host a transport joins it to, or carry its own query', async () => {
    const fetch = vi.fn(async () => Response.json({ success: true, errors: [], messages: [], result: {} }));
    const transport = createProxyTransport({ baseUrl: 'https://app.example', headers: { Authorization: 'Bearer user' }, fetch });
    for (const path of ['@evil.example/namespaces', '.evil.example/namespaces', '/namespaces/ns/tokens/..?x', '/namespaces/ns#x']) {
      await expect(transport.request({ method: 'GET', path })).rejects.toMatchObject({ status: 400 });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a `/` inside a name or id stays in it: only a raw file ref may hold one', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const request = vi.spyOn(mock, 'request');
    const client = createArtifactsClient({ transport: mock });
    await expect(client.deleteNamespace('acme-agents/repos/agent-checkout-app')).rejects.toMatchObject({ status: 400 });
    await expect(client.getRepo('acme-agents', 'agent-checkout-app/tokens')).rejects.toMatchObject({ status: 400 });
    await expect(client.repo('acme-agents', 'agent-checkout-app').tokens.revoke('a/../../repos/x')).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
    const { branches } = await client.repo('acme-agents', 'agent-checkout-app').refs();
    const nested = branches.find((branch) => branch.name.includes('/'));
    expect(nested).toBeDefined();
    await expect(client.repo('acme-agents', 'agent-checkout-app').raw({ ref: nested?.name ?? '', path: 'README.md' })).resolves.toBeDefined();
  });
});

describe('a bearer transport shared across sign-ins', () => {
  it('client.setSession makes it load the next user\'s token, and a request from before the switch does not retry as them', async () => {
    let user = 'alice';
    const sent: Array<string> = [];
    let refuse = false;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('Authorization') ?? '');
      return refuse ? new Response('', { status: 401 }) : Response.json({ success: true, errors: [], messages: [], result: { namespace: 'ns' } });
    });
    const transport = createTokenTransport({ baseUrl: 'https://api.example', getToken: () => user, refreshToken: () => `${user}-refreshed`, fetch });
    const client = createArtifactsClient({ transport });
    client.setSession('alice');
    await client.getNamespace('ns');
    user = 'bob';
    client.setSession('bob');
    await client.getNamespace('ns');
    expect(sent).toEqual(['Bearer alice', 'Bearer bob']);

    refuse = true;
    const late = client.getNamespace('ns');
    user = 'carol';
    client.setSession('carol');
    await expect(late).rejects.toMatchObject({ status: 401 });
    expect(sent.at(-1)).toBe('Bearer bob');
  });
});

const commit = (message: string) => ({ commits: [{ message, files: { 'a.txt': message } }] });

describe('trimmed lists', () => {
  it('a search or a count says nothing about the repos and namespaces filterRepos and filterNamespaces hide', async () => {
    const handler = createArtifactsHandler({
      transport: createMockArtifactsTransport({
        latencyMs: 0,
        includeDefaultData: false,
        repos: { shared: { 'tenant-a-app': commit('a'), 'tenant-b-secret': commit('b'), 'tenant-b-other': commit('c') }, hidden: { x: commit('x') } },
      }),
      authorize: allowAll,
      filterRepos: (_request, repos) => repos.filter((repo) => repo.name.startsWith('tenant-a-')),
      filterNamespaces: (_request, namespaces) => namespaces.filter((ns) => ns.namespace === 'shared'),
    });
    const list = async (query: string) => {
      const res = await handler(new Request(`https://x.test/namespaces/shared/repos?${query}`));
      return (await res.json()) as unknown;
    };
    for (const limit of ['', '&limit=1']) {
      expect(await list(`search=secret${limit}`)).toEqual(await list(`search=zzz${limit}`));
    }
    expect(await list('search=APP')).toMatchObject({ result: [{ name: 'tenant-a-app' }], result_info: { count: 1 } });
    const namespaces = (await (await handler(new Request('https://x.test/namespaces?limit=50'))).json()) as { result_info: unknown };
    expect(namespaces.result_info).toEqual({ count: 1, has_more: false });
  });

  it('filterRepos hides a repo from every read, delete, fork and token route by name: a hidden repo answers the same 404 as a missing one', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0, includeDefaultData: false, repos: { ns: { open: commit('o'), hidden: commit('h') } } });
    const handler = createArtifactsHandler({ transport: mock, authorize: allowAll, filterRepos: (_request, repos) => repos.filter((repo) => repo.name !== 'hidden') });
    type Body = Record<string, string | number>;
    const send = (method: string, path: string, body?: Body) =>
      handler(new Request(`https://x.test/namespaces/ns/${path}`, { method, headers: json, body: body && JSON.stringify(body) }));
    const requestsOf = async (repo: string): Promise<Array<[string, string, Body?]>> => {
      const { data: [head] } = await mock.request<Array<{ hash: string; treeHash: string }>>({ method: 'GET', path: `/namespaces/ns/repos/${repo}/log` });
      const { data: [blob] } = await mock.request<Array<{ hash: string }>>({ method: 'GET', path: `/namespaces/ns/repos/${repo}/tree/${head?.treeHash}` });
      const { data: token } = await mock.request<{ id: string }>({ method: 'POST', path: '/namespaces/ns/tokens', body: { repo, scope: 'read', ttl: 60 } });
      const reads = ['', '/_sdk/refs', '/log', '/file?ref=main&path=a.txt', '/raw/main/a.txt', `/commit/${head?.hash}`, `/tree/${head?.treeHash}`, `/blob/${blob?.hash}`, '/tokens'];
      return [
        ...reads.map((read): [string, string] => ['GET', `repos/${repo}${read}`]),
        ['POST', `repos/${repo}/fork`, { name: `copy-of-${repo}` }],
        ['POST', 'tokens', { repo, scope: 'read', ttl: 60 }],
        ['DELETE', `tokens/${token.id}?repo=${repo}`],
        ['DELETE', `repos/${repo}`],
      ];
    };
    const missing = await (await send('GET', 'repos/nope/log')).text();
    for (const repo of ['open', 'hidden']) {
      for (const [method, path, body] of await requestsOf(repo)) {
        const res = await send(method, path, body);
        const text = await res.text();
        expect([method, path, repo === 'open' ? res.ok : text]).toEqual([method, path, repo === 'open' ? true : missing]);
      }
    }
    expect(JSON.parse(missing)).toMatchObject({ errors: [{ code: 10_200, message: 'Repository not found' }] });
    await expect(mock.request({ method: 'GET', path: '/namespaces/ns/repos/hidden' })).resolves.toMatchObject({ data: { name: 'hidden' } });
    await expect(mock.request({ method: 'GET', path: '/namespaces/ns/repos/open' })).rejects.toMatchObject({ status: 404 });
  });
});

const cursorOf = (states: Array<object>) =>
  btoa(JSON.stringify({ v: 1, key: JSON.stringify(['*', '', '', '', 50]), states })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

describe('listReposAcross cursors', () => {
  it('a cursor names no more namespaces than maxNamespaces, and its states are checked whole', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const request = vi.spyOn(mock, 'request');
    const client = createArtifactsClient({ transport: mock });
    const many = Array.from({ length: 30 }, (_, i) => ({ namespace: `ns${i}`, skip: 0 }));
    await expect(client.listReposAcross('all', { cursor: cursorOf(many) })).rejects.toMatchObject({ status: 413 });
    await expect(client.listReposAcross('all', { cursor: cursorOf([{ namespace: 'ns0', skip: 0, failed: { status: 'x', message: 1 } }]) })).rejects.toMatchObject({ status: 400 });
    await expect(client.listReposAcross('all', { cursor: 'A'.repeat(100_000) })).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('object caches', () => {
  it('deleting a namespace forgets what was read from its repos', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    const reads: Array<string> = [];
    const transport: typeof mock = {
      ...mock,
      request: <T>(req: TransportRequest) => {
        reads.push(`${req.method} ${req.path}`);
        return req.method === 'DELETE' ? Promise.resolve({ data: undefined as T }) : mock.request<T>(req);
      },
    };
    const client = createArtifactsClient({ transport });
    const repo = client.repo('acme-agents', 'agent-checkout-app');
    const [head] = (await repo.commits({ limit: 1 })).items;
    await repo.commit(head?.hash ?? '');
    const before = reads.length;
    await client.deleteNamespace('acme-agents');
    await repo.commit(head?.hash ?? '');
    expect(reads.slice(before)).toEqual(['DELETE /namespaces/acme-agents', `GET /namespaces/acme-agents/repos/agent-checkout-app/commit/${head?.hash}`]);
  });
});

describe('setup', () => {
  it('allowTemplateUrl without a list of hosts throws at setup, in the handler and the engine', () => {
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    for (const allowTemplateUrl of [{}, { hosts: undefined }, { host: ['github.com'] }, { hosts: [] }, { hosts: [''] }, null]) {
      // What JavaScript callers, casts and unset variables can pass, past the types.
      expect(() => createArtifactsHandler({ transport, authorize: allowAll, allowTemplateUrl } as never)).toThrow(TypeError);
      expect(() => createArtifactsClient({ transport, engine: { allowTemplateUrl } as never })).toThrow(TypeError);
    }
    expect(() => createArtifactsHandler({ transport, authorize: allowAll, allowTemplateUrl: { hosts: ['github.com'] } })).not.toThrow();
  });
});

/** A request's status, and the message of a 403 that has a body. */
async function statusAndDenial(handler: (request: Request) => Promise<Response>, method: string, url: string) {
  const res = await handler(new Request(url, { method }));
  return [res.status, res.status === 403 && method !== 'HEAD' ? ((await res.json()) as { errors: Array<{ message: string }> }).errors[0]?.message : undefined];
}

describe('authorize rule maps', () => {
  const reads = { log: { GET: true }, refs: { GET: true }, paths: { GET: true }, commit: { GET: true }, tree: { GET: true }, blob: { GET: true }, file: { GET: true }, raw: { GET: true } } as const;
  const rules: AuthorizeRules = {
    ...reads,
    namespaces: false,
    namespace: { GET: true, DELETE: false },
    repos: { GET: true, POST: false },
    repo: { GET: (_request, route) => route.repo === 'agent-checkout-app', DELETE: false },
    tokens: false,
    fork: false,
    import: false,
    'from-template': false,
  };

  // `authorize` refuses `repo` (403) and allows `log` (200) via a stub binding.
  const stubRepo: Partial<ArtifactsWorkerRepo> = { log: async () => [] };
  const stubBinding: Partial<ArtifactsWorkerBinding> = { get: async () => stubRepo as ArtifactsWorkerRepo };
  const readOnly = (request: Request) =>
    handleArtifacts(request, { binding: stubBinding as ArtifactsWorkerBinding, authorize: { ...reads, namespace: false, repos: false, repo: { GET: false } } });

  it('refuses (403) a route or method the map does not list, and HEAD uses the GET rule', async () => {
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    const repo = 'https://x.test/namespaces/acme-agents/repos/agent-checkout-app';
    const handler = createArtifactsHandler({ transport, authorize: rules });
    expect(await statusAndDenial(handler, 'GET', repo)).toEqual([200, undefined]);
    const headFull = await handler(new Request(repo, { method: 'HEAD' }));
    expect([headFull.status, await headFull.text()]).toEqual([200, '']);
    expect(await statusAndDenial(handler, 'HEAD', 'https://x.test/namespaces/acme-agents/repos/other')).toEqual([403, undefined]);
    expect(await statusAndDenial(handler, 'GET', `${repo}/log`)).toEqual([200, undefined]);
    expect(await statusAndDenial(handler, 'DELETE', repo)).toEqual([403, 'Forbidden by Artifacts proxy authorization policy']);
    // A JavaScript map, or one from before the SDK added a route or method.
    const { log: _log, ...withoutLog } = rules;
    const older = createArtifactsHandler({ transport, authorize: { ...withoutLog, repo: { GET: true } } as never });
    expect(await statusAndDenial(older, 'GET', `${repo}/log`)).toEqual([403, "This proxy's authorize rules do not list GET log"]);
    expect(await statusAndDenial(older, 'DELETE', repo)).toEqual([403, "This proxy's authorize rules do not list DELETE repo"]);

    const headReadOnly = await readOnly(new Request('https://x.test/namespaces/_default/repos/app/log', { method: 'HEAD' }));
    expect([headReadOnly.status, await headReadOnly.text()]).toEqual([200, '']);
    expect(await statusAndDenial(readOnly, 'HEAD', 'https://x.test/namespaces/_default/repos/app')).toEqual([403, undefined]);
    expect(await statusAndDenial(readOnly, 'GET', 'https://x.test/namespaces/_default/repos/app')).toEqual([403, 'Forbidden by Artifacts proxy authorization policy']);
  });

  it('a missing resource or a write key on handleArtifacts is a type error, and a key the SDK does not know or a function a TypeError at setup', async () => {
    const transport = createMockArtifactsTransport({ latencyMs: 0 });
    const { raw: _raw, ...withoutRaw } = rules;
    // @ts-expect-error -- every resource needs a rule, so a new SDK route is a decision
    expect(() => createArtifactsHandler({ transport, authorize: withoutRaw })).not.toThrow();
    // @ts-expect-error -- a resource is `false` or a rule per method, so `true` cannot also allow DELETE
    expect(() => createArtifactsHandler({ transport, authorize: { ...rules, repo: true } })).toThrow('`authorize.repo` must be false or a rule for each method');
    const binding = {} as ArtifactsWorkerBinding;
    const readRules = { ...reads, namespace: false, repos: false, repo: false } as const;
    // @ts-expect-error -- handleArtifacts answers writes with a 405 first, so its map has no write keys
    expect((await handleArtifacts(new Request('https://x.test/'), { binding, authorize: { ...readRules, fork: false } })).status).toBe(400);
    for (const [authorize, message] of [
      [{ ...rules, logs: { GET: true } }, '`authorize.logs` is not a route resource'],
      [{ ...rules, log: { GET: true, HEAD: true } }, '`authorize.log.HEAD`: log takes GET (HEAD uses the GET rule)'],
      [{ ...rules, log: { GET: 'yes' } }, '`authorize.log.GET` must be true, false or a function'],
      [null, '`authorize` is required'],
    ] as const) {
      expect(() => createArtifactsHandler({ transport, authorize } as never)).toThrow(message);
    }
    const takesRules = /`authorize` takes a rule map, not a function.*See https:\/\/github\.com\/cloudflare\/artifacts-sdk\/blob\/main\/docs\/guides\/proxy-worker\.md#2-write-authorize$/;
    expect(() => createArtifactsHandler({ transport, authorize: () => true } as never)).toThrow(takesRules);
    await expect(handleArtifacts(new Request('https://x.test/'), { binding, authorize: () => true } as never)).rejects.toThrow(takesRules);
  });
});

describe('per-call limits', () => {
  it('a limit that is NaN, Infinity or negative is a 400, not a lifted cap', async () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const repo = client.repo('acme-agents', 'agent-checkout-app');
    const [head] = (await repo.commits({ limit: 1 })).items;
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      await expect(repo.fileTree(head?.treeHash ?? '', { maxEntries: bad })).rejects.toMatchObject({ status: 400 });
      await expect(repo.commitDiff(head?.hash ?? '', { maxTotalBytes: bad })).rejects.toMatchObject({ status: 400 });
      await expect(repo.commits({ offset: bad })).rejects.toMatchObject({ status: 400 });
    }
  });

  it('a binding refuses a log limit or offset REST would refuse', async () => {
    const log = vi.fn(async () => []);
    const repo: Partial<ArtifactsWorkerRepo> = { log };
    const binding: Partial<ArtifactsWorkerBinding> = { get: async () => repo as ArtifactsWorkerRepo };
    const handler = createArtifactsHandler({ namespaces: { ns: binding as ArtifactsWorkerBinding }, authorize: allowAll });
    for (const query of ['limit=100000000', 'limit=-1', 'offset=-5', 'offset=1.5', 'limit=abc']) {
      expect((await handler(new Request(`https://x.test/namespaces/ns/repos/app/log?${query}`))).status).toBe(400);
    }
    expect((await handler(new Request('https://x.test/namespaces/ns/repos/app/log?limit=1000&offset=10'))).status).toBe(200);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('read-only handleArtifacts', () => {
  it('a write or a token route is a 405 that says why, and an unknown binding a 404, none reaching a binding', async () => {
    const get = vi.fn<ArtifactsWorkerBinding['get']>();
    const binding: Partial<ArtifactsWorkerBinding> = { get, create: vi.fn(), delete: vi.fn() };
    const send = (method: string, path: string, body?: string) =>
      handleArtifacts(new Request(`https://x.test${path}`, { method, headers: json, body }), { bindings: { ns: binding as ArtifactsWorkerBinding } });
    const rows: Array<[string, string, string | undefined, number, string | null]> = [
      ['POST', '/namespaces/ns/repos', '{"name":"app"}', 405, 'GET, HEAD'],
      ['DELETE', '/namespaces/ns/repos/app', undefined, 405, 'GET, HEAD'],
      ['POST', '/namespaces/ns/tokens', '{"repo":"app","scope":"read","ttl":60}', 405, 'GET, HEAD'],
      ['GET', '/namespaces/ns/repos/app/tokens', undefined, 405, ''],
      ['GET', '/namespaces/other/repos/app', undefined, 404, null],
      ['GET', '/namespaces/_default/repos/app', undefined, 404, null],
    ];
    for (const [method, path, body, status, allow] of rows) {
      const res = await send(method, path, body);
      const { errors }: { errors: Array<{ message: string }> } = await res.json();
      expect([method, path, res.status, res.headers.get('allow'), res.headers.get('x-content-type-options')]).toEqual([method, path, status, allow, 'nosniff']);
      expect(errors[0]?.message).toMatch(status === 405 ? /read-only/ : /binding/);
    }
    expect(get).not.toHaveBeenCalled();
    expect(binding.create).not.toHaveBeenCalled();
  });

  it('answers 404 outside basePath before the read-only check, names createArtifactsHandler for listing namespaces, and logs as handleArtifacts', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const options = { bindings: { ns: {} as ArtifactsWorkerBinding }, basePath: '/api/artifacts', authorize: everyRoute(() => { throw new Error('boom'); }) };
    const send = async (method: string, path: string) => {
      const res = await handleArtifacts(new Request(`https://x.test${path}`, { method }), options);
      const { errors }: { errors: Array<{ message: string }> } = await res.json();
      return [res.status, errors[0]?.message];
    };
    expect(await send('POST', '/other')).toEqual([404, expect.stringContaining('outside /api/artifacts')]);
    expect(await send('GET', '/api/artifacts/namespaces')).toEqual([403, expect.stringContaining('use createArtifactsHandler with filterNamespaces')]);
    expect(await send('GET', '/api/artifacts/namespaces/ns/repos')).toEqual([403, expect.any(String)]);
    expect(logged.mock.calls[0]?.[0]).toMatch(/^handleArtifacts: authorize failed/);
    logged.mockRestore();
  });

  it('a binding that is both `binding` and a named one is that name to authorize and filterRepos, so `_default` cannot skip a rule for it', async () => {
    const binding: Partial<ArtifactsWorkerBinding> = { list: async () => ({ repos: [], total: 0 }) };
    const seen: Array<string | undefined> = [];
    const res = await handleArtifacts(new Request('https://x.test/namespaces/_default/repos'), {
      binding: binding as ArtifactsWorkerBinding,
      bindings: { acme: binding as ArtifactsWorkerBinding },
      authorize: everyRoute((_request, route) => (seen.push(route.namespace), true)),
      filterRepos: (_request, repos, route) => (seen.push(route.namespace), repos),
    });
    expect([res.status, seen]).toEqual([200, ['acme', 'acme']]);
  });
});

describe('proxy responses', () => {
  it('an upstream CORS grant, cookie or HTML error page does not reach the browser: the error comes back as JSON', async () => {
    const api = createArtifactsHandler({
      accountId: 'a',
      apiToken: 't',
      authorize: allowAll,
      fetch: async () =>
        new Response('<script>alert(1)</script>', {
          status: 500,
          headers: {
            'Content-Type': 'text/html',
            'Access-Control-Allow-Origin': 'https://evil.example',
            'Access-Control-Allow-Credentials': 'true',
            'Set-Cookie': 'session=upstream',
            'Retry-After': '5',
          },
        }),
    });
    const res = await api(new Request('https://x.test/namespaces/ns/repos/app/log'));
    expect(res.status).toBe(500);
    expect(Object.fromEntries(res.headers)).toEqual({
      'cache-control': 'private, no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-type': 'application/json',
      'retry-after': '5',
      'x-content-type-options': 'nosniff',
    });
    expect(await res.text()).not.toContain('script');
    // The handler's own 400, which echoes the path, gets the same content policy.
    const refused = await api(new Request('https://x.test/namespaces/ns/repos/app/%3Cscript%3E'));
    expect([refused.status, refused.headers.get('x-content-type-options'), refused.headers.get('content-security-policy')]).toEqual([400, 'nosniff', "default-src 'none'; sandbox"]);
  });

  it('only an Artifacts 4xx error envelope reaches the browser as sent; other error text is logged, not answered', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failures = [
      createArtifactsError('D1_ERROR at /srv/internal/store.ts:88', 500, [{ code: 0, message: 'D1_ERROR at /srv/internal/store.ts:88' }]),
      // The server's own API token refused: not the caller's denial.
      createArtifactsError('Authentication error', 403, [{ code: 10_000, message: 'Authentication error' }]),
      createArtifactsError('<html>Not found at /srv/internal</html>', 404),
      createArtifactsError('Invalid repo name', 400, [{ code: 10_101, message: 'Invalid repo name' }]),
    ];
    const answers = [];
    for (const failure of failures) {
      const handler = createArtifactsHandler({ transport: { request: () => Promise.reject(failure) }, authorize: allowAll });
      const res = await handler(new Request('https://x.test/namespaces/ns/repos/app'));
      answers.push([res.status, (await res.json()).errors[0]]);
    }
    expect(answers).toEqual([
      ...[500, 403, 404].map((status) => [status, { code: 0, message: `The Artifacts request failed upstream (HTTP ${status}); the server log has the details` }]),
      [400, { code: 10_101, message: 'Invalid repo name' }],
    ]);
    // The refs route's own 404 and 413 carry no upstream text, so they keep their message.
    const refsAnswers = [];
    for (const advertisement of [new Response('gone', { status: 404 }), new Response('x', { headers: { 'Content-Length': String(2 ** 30) } })]) {
      const { fetch } = restStub();
      const api = createArtifactsHandler({ accountId: 'a', apiToken: 't', authorize: allowAll, fetch: async (input, init) => (String(input).includes('/info/refs') ? advertisement : fetch(input, init)) });
      const res = await api(new Request('https://x.test/namespaces/ns/repos/app/_sdk/refs'));
      refsAnswers.push([res.status, (await res.json()).errors[0].message]);
    }
    expect(refsAnswers).toEqual([[404, expect.stringContaining('no ref list')], [413, expect.stringContaining('ref list is over')]]);
    expect(logged.mock.calls.map(([, error]: Array<unknown>) => error)).toEqual(failures.slice(0, 3));
    logged.mockRestore();
  });

  it('passes Artifacts quota messages (10307-10309) through the proxy for binding, REST and mock, while hiding other 403s', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Binding transport: createArtifactsHandler and handleArtifacts pass 10308, 10309 and 10307 (even without numericCode).
    const bindingCases = [
      ['STORAGE_LIMIT_EXCEEDED', 10_308, 403, 'ArtifactsUnauthorizedError', 'Account storage limit exceeded', false],
      ['REPO_COUNT_LIMIT_EXCEEDED', 10_309, 403, 'ArtifactsUnauthorizedError', 'Repository count limit exceeded', false],
      ['OPS_LIMIT_EXCEEDED', 10_307, 429, 'ArtifactsRateLimitError', 'Daily operation limit exceeded', true],
    ] as const;
    for (const [bindingCode, code, status, name, message, isRateLimited] of bindingCases) {
      const fail = async () => {
        throw Object.assign(new Error(message), { name: 'ArtifactsError', code: bindingCode });
      };
      const binding: ArtifactsWorkerBinding = { create: fail, get: fail, list: fail, import: fail, delete: fail };
      const caught = await viaProxy(createArtifactsHandler({ namespaces: { ns: binding }, authorize: allowAll }))
        .createRepo('ns', { name: 'app' })
        .catch((error: unknown) => error);
      expect(caught).toMatchObject({ name, status, code, message, isNotFound: false, isRateLimited, retryAfterSeconds: undefined });
      const readCaught = await viaProxy((request) => handleArtifacts(request, { bindings: { ns: binding } }))
        .getRepo('ns', 'app')
        .catch((error: unknown) => error);
      expect(readCaught).toMatchObject({ name, status, code, message, isNotFound: false, isRateLimited, retryAfterSeconds: undefined });
    }

    // REST transport: 403 storage/repo-count and 429 daily limit (preserving Retry-After) pass through.
    const restCases = [
      [403, 10_308, 'ArtifactsUnauthorizedError', 'Account storage limit exceeded', false, undefined],
      [403, 10_309, 'ArtifactsUnauthorizedError', 'Repository count limit exceeded', false, undefined],
      [429, 10_307, 'ArtifactsRateLimitError', 'Daily operation limit exceeded', true, 3600],
    ] as const;
    for (const [status, code, name, message, isRateLimited, retryAfter] of restCases) {
      const headers = new Headers(json);
      if (retryAfter !== undefined) {
        headers.set('Retry-After', String(retryAfter));
      }
      const handler = createArtifactsHandler({
        accountId: 'a',
        apiToken: 't',
        authorize: allowAll,
        fetch: async () => new Response(JSON.stringify({ result: null, success: false, errors: [{ code, message }], messages: [] }), { status, headers }),
      });
      const caught = await viaProxy(handler)
        .createRepo('ns', { name: 'app' })
        .catch((error: unknown) => error);
      expect(caught).toMatchObject({ name, status, code, message, isNotFound: false, isRateLimited, retryAfterSeconds: retryAfter });
    }

    // Mock transport: same quota envelopes through the proxy.
    for (const [limitError, status, code, name, message, isRateLimited] of [
      ['STORAGE_LIMIT_EXCEEDED', 403, 10_308, 'ArtifactsUnauthorizedError', 'Account storage limit exceeded', false],
      ['OPS_LIMIT_EXCEEDED', 429, 10_307, 'ArtifactsRateLimitError', 'Daily operation limit exceeded', true],
    ] as const) {
      const handler = createArtifactsHandler({
        transport: createMockArtifactsTransport({ latencyMs: 0, limitError }),
        authorize: allowAll,
      });
      const caught = await viaProxy(handler)
        .createRepo('acme-agents', { name: 'app' })
        .catch((error: unknown) => error);
      expect(caught).toMatchObject({ name, status, code, message, isNotFound: false, isRateLimited, retryAfterSeconds: undefined });
    }

    // Other 403 codes (and mixed, 401, or non-envelope JSON bodies) stay hidden and are logged.
    const hiddenCases: ReadonlyArray<readonly [number, unknown]> = [
      [403, { result: null, success: false, errors: [{ code: 10_004, message: 'Preview routing is not available for this request.' }], messages: [] }],
      [403, { result: null, success: false, errors: [{ code: 10_308, message: 'Storage full' }, { code: 10_000, message: 'Internal token detail' }], messages: [] }],
      [401, { result: null, success: false, errors: [{ code: 10_308, message: 'Not a quota status' }], messages: [] }],
      [403, { errors: [{ code: 10_308, message: 'Not an Artifacts envelope' }] }],
    ];
    for (const [status, body] of hiddenCases) {
      const handler = createArtifactsHandler({
        accountId: 'a',
        apiToken: 't',
        authorize: allowAll,
        fetch: async () => new Response(JSON.stringify(body), { status, headers: json }),
      });
      const caught = await viaProxy(handler)
        .createRepo('ns', { name: 'app' })
        .catch((error: unknown) => error);
      expect(caught).toMatchObject({
        name: 'ArtifactsUnauthorizedError',
        status,
        code: 0,
        message: `The Artifacts request failed upstream (HTTP ${status}); the server log has the details`,
        isNotFound: false,
      });
    }
    expect(logged).toHaveBeenCalledTimes(hiddenCases.length);
    logged.mockRestore();
  });
});

describe('file reads', () => {
  it('maxBytes stops a file read past it, and an error body is read only so far', async () => {
    const client = createArtifactsClient({ transport: createMockArtifactsTransport({ latencyMs: 0 }) });
    const repo = client.repo('acme-agents', 'agent-checkout-app');
    await expect(repo.file({ ref: 'HEAD', path: 'README.md', maxBytes: 4 })).rejects.toMatchObject({ status: 413 });
    await expect(repo.fileText({ ref: 'HEAD', path: 'README.md', maxBytes: 4 })).rejects.toMatchObject({ status: 413 });
    await expect(repo.raw({ ref: 'HEAD', path: 'README.md', maxBytes: 4 })).rejects.toMatchObject({ status: 413 });
    const readme = await repo.file({ ref: 'HEAD', path: 'README.md', maxBytes: 1_000_000 });
    expect(readme.size).toBeGreaterThan(4);
    const tree = await repo.fileTree((await repo.commits({ limit: 1 })).items[0]?.treeHash ?? '');
    const blobHash = tree.find((node) => node.path === 'README.md')?.hash ?? '';
    await expect(repo.blobBytes(blobHash, { maxBytes: 4 })).rejects.toMatchObject({ status: 413 });
    await expect(repo.blob(blobHash, { maxBytes: 4 })).rejects.toMatchObject({ status: 413 });
    expect((await repo.blobBytes(blobHash, { maxBytes: 1_000_000 })).byteLength).toBe(readme.size);

    let pulled = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled += 1024;
        controller.enqueue(new Uint8Array(1024).fill(120));
      },
    });
    const transport = createProxyTransport({ baseUrl: 'https://app.example', fetch: async () => new Response(huge, { status: 500 }) });
    await expect(transport.request({ method: 'GET', path: '/namespaces' })).rejects.toMatchObject({ status: 500 });
    expect(pulled).toBeLessThan(200 * 1024);
  });

  it('closing a capped preview or dropping a diff cancels the body it was reading', async () => {
    const mock = createMockArtifactsTransport({ latencyMs: 0 });
    let cancels = 0;
    const waiting: Array<() => void> = [];
    // A body that keeps coming after its headers, one chunk every few ms.
    const trickle: ArtifactsTransport = {
      request: async (req) => {
        if (req.responseType !== 'stream') {
          return mock.request(req);
        }
        const data = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            waiting.shift()?.();
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
            controller.enqueue(new Uint8Array(8));
          },
          cancel: () => {
            cancels++;
          },
        });
        return { data: data as never };
      },
    };
    const repo = createArtifactsClient({ transport: trickle }).repo('acme-agents', 'agent-checkout-app');
    const [tip] = (await repo.commits({ limit: 1 })).items;
    for (const read of [
      (signal: AbortSignal) => repo.fileText({ ref: 'HEAD', path: 'README.md', maxBytes: 1_000_000 }, { signal }),
      (signal: AbortSignal) => repo.commitDiff(tip?.hash ?? '', { signal }),
    ]) {
      const before = cancels;
      const controller = new AbortController();
      const reading = new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
      const pending = read(controller.signal);
      await reading;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(cancels).toBeGreaterThan(before);
    }
  });

  it('mutating returned bytes does not corrupt cached reads, and read result types are readonly', async () => {
    const mock = createMockArtifactsTransport({
      latencyMs: 0,
      includeDefaultData: false,
      repos: {
        ns: {
          app: {
            commits: [{ message: 'init', files: { 'a.txt': 'hello' } }],
          },
        },
      },
    });
    const client = createArtifactsClient({ transport: mock });
    const repo = client.repo('ns', 'app');
    const [tip] = (await repo.commits({ limit: 1 })).items;
    const [entry] = await repo.tree(tip!.treeHash);
    const hash = entry!.hash;
    const expected = new TextEncoder().encode('hello');

    // Cache miss + cache hit (uncapped and capped) all return fresh byte copies.
    const miss = await repo.blobBytes(hash);
    miss[0] = 0;
    const hit = await repo.blobBytes(hash);
    expect(hit).toEqual(expected);
    hit[0] = 1;
    expect(await repo.blobBytes(hash, { maxBytes: 100 })).toEqual(expected);

    const blob = await repo.blob(hash);
    blob.bytes[0] = 2;
    expect((await repo.blob(hash)).bytes).toEqual(expected);

    const raw = await repo.raw({ ref: 'HEAD', path: 'a.txt' });
    raw.bytes[0] = 3;
    expect((await repo.raw({ ref: 'HEAD', path: 'a.txt' })).bytes).toEqual(expected);
    const rawCapped = await repo.raw({ ref: 'HEAD', path: 'a.txt', maxBytes: 100 });
    rawCapped.bytes[0] = 4;
    expect((await repo.raw({ ref: 'HEAD', path: 'a.txt', maxBytes: 100 })).bytes).toEqual(expected);

    // Node Buffer.prototype.slice returns a shared view; copying with new Uint8Array keeps the backing Buffer and cache isolated.
    const BufferCtor = (globalThis as { Buffer?: { from(data: ReadonlyArray<number>): Uint8Array } }).Buffer;
    expect(BufferCtor).toBeDefined();
    const backing = BufferCtor ? BufferCtor.from([42, 43]) : new Uint8Array([42, 43]);
    expect(backing.slice().buffer).toBe(backing.buffer);
    const bufClient = createArtifactsClient({
      transport: { request: async () => ({ data: backing as never, contentType: 'application/octet-stream' }) },
    });
    const sha = 'a'.repeat(40);
    const firstBuf = await bufClient.getBlobBytes('ns', 'app', sha);
    firstBuf[0] = 99;
    expect(backing[0]).toBe(42);
    expect((await bufClient.getBlobBytes('ns', 'app', sha))[0]).toBe(42);
    const rawBuf = await bufClient.getRawFile('ns', 'app', { ref: sha, path: 'a.bin' });
    rawBuf.bytes[0] = 88;
    expect(backing[0]).toBe(42);

    // Type-level check: read results reject in-place mutation.
    const _readonlyCheck = async () => {
      const tree = await repo.tree(tip!.treeHash);
      // @ts-expect-error tree entries array is readonly
      const _mutableTree: Array<unknown> = tree;
      const refs = await repo.refs();
      // @ts-expect-error refs branches array is readonly
      const _mutableBranches: Array<unknown> = refs.branches;
      const commits = await repo.commits();
      // @ts-expect-error paginated items array is readonly
      const _mutableItems: Array<unknown> = commits.items;
      // @ts-expect-error commit parents array is readonly
      const _mutableParents: Array<string> = tip!.parents;
      const diff = await repo.commitDiff(tip!.hash);
      // @ts-expect-error diff files array is readonly
      const _mutableFiles: Array<unknown> = diff.files;
      // @ts-expect-error diff stats fields are readonly
      diff.stats.additions = 0;
      const changes = await repo.lastChanges('HEAD', '');
      // @ts-expect-error lastChanges pending array is readonly
      const _mutablePending: Array<string> = changes.pending;
      // @ts-expect-error lastChanges entries map is readonly
      changes.entries['a.txt'] = tip!;
      void [_mutableTree, _mutableBranches, _mutableItems, _mutableParents, _mutableFiles, _mutablePending];
    };
    void _readonlyCheck;
  });
});

describe('mock', () => {
  it('a default-branch-only fork or shallow import serves nothing it left behind; a name being imported is taken; a namespace must be a string', async () => {
    const url = 'https://example.com/raced';
    const commits: Array<{ message: string; files: Record<string, string> }> = [
      { message: 'old', files: { 'secret.txt': 'left behind' } },
      { message: 'new', files: { 'README.md': 'kept' } },
    ];
    const mock = createMockArtifactsTransport({ latencyMs: 0, importDelayMs: 30, importSources: { [url]: { commits } } });
    const client = createArtifactsClient({ transport: mock });
    const refs = await client.listRefs('acme-agents', 'agent-checkout-app');
    const other = refs.branches.find((branch) => branch.name !== refs.defaultBranch);
    await client.forkRepo('acme-agents', 'agent-checkout-app', { name: 'main-only', defaultBranchOnly: true });
    // Artifacts currently copies every branch and tag regardless of `defaultBranchOnly`.
    const forkedRefs = await client.listRefs('acme-agents', 'main-only');
    expect(forkedRefs.branches).toEqual(refs.branches);
    expect(forkedRefs.tags).toEqual(refs.tags);
    await expect(client.getCommit('acme-agents', 'main-only', other?.hash ?? '')).resolves.toMatchObject({ hash: other?.hash });

    const importing = client.importRepo('acme-agents', 'raced', { url, depth: 1 });
    await expect(client.createRepo('acme-agents', { name: 'raced' })).rejects.toMatchObject({ status: 409 });
    await importing;
    await client.importRepo('acme-agents', 'whole', { url });
    const [, old] = (await client.listCommits('acme-agents', 'whole', { limit: 2 })).items;
    const [secret] = await client.getFileTree('acme-agents', 'whole', old?.treeHash ?? '');
    expect(secret?.path).toBe('secret.txt');
    await expect(client.getBlobBytes('acme-agents', 'raced', secret?.hash ?? '')).rejects.toMatchObject({ status: 404 });

    await expect(
      mock.request({ method: 'POST', path: '/namespaces', body: {} })
    ).rejects.toMatchObject({ status: 400 });
  });
});
