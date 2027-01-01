import { describe, expect, it, vi } from 'vite-plus/test';
import { allowAll } from './authorize.test-helpers.js';
import type { ArtifactsWorkerBinding } from './binding.js';
import { createMockArtifactsTransport } from './mock/index.js';
import { artifactsPath } from './paths.js';
import { ROUTE_METHODS, parseArtifactsRequest } from './routes.js';
import type { ArtifactsRoute } from './routes.js';
import { createArtifactsHandler, createBindingTransport, createCloudflareTransport } from './server/index.js';
import type { TransportRequest } from './transport.js';

const hash = 'a'.repeat(40);
const scope = { namespace: 'acme.agents', repo: 'app_1.x-y' };

/** A path or query value as written, and its answer: the path sent on, or the error status (and code). */
const ROUTE_CASES: Array<[TransportRequest['method'], string, TransportRequest['query'], string | number | [number, number]]> = [
  // What the proxy's URL filter (`%2e%2e`, `%2f..`, `..%2f`, `%00`, `%5c` anywhere) caught. Query values arrive decoded once.
  ['GET', '/namespaces/ns/repos/%2e%2e', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main/%2E%2e/x', undefined, 400],
  ['GET', '/namespaces/ns/repos/%252e%252e', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main/%25252e%25252e/x', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main%2f../x', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/..%2fmain/x', undefined, 400],
  ['GET', '/namespaces/ns/repos/app%2f..', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main/a%2f..%2fb', undefined, 400],
  ['GET', '/namespaces/ns/repos/app%00', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main/a%2500.md', undefined, 400],
  ['GET', '/namespaces/ns/repos/app%5c', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/main/a%255c..%255cb', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: '../x' }, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: '%2e%2e/x' }, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: 'a/..%2fb' }, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: 'a\u0000' }, 400],
  ['GET', '/namespaces/ns/repos/app/log', { ref: '..%2fmain' }, 400],
  ['GET', '/namespaces/ns/repos/app/log', { ref: String.raw`a\b` }, 400],
  ['DELETE', '/namespaces/ns/tokens/t1', { repo: '..' }, 400],
  ['GET', '/namespaces/ns/repos', { cursor: '%5c' }, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: '%%2f..' }, 400],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: '%25252e%25252e/x' }, 400],
  // A name, ref or path the filter refused but that moves nothing: served.
  ['GET', '/namespaces/ns/repos/app/raw/main/a%2e%2eb.md', undefined, '/namespaces/ns/repos/app/raw/main/a..b.md'],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: 'docs/100%.md' }, '/namespaces/ns/repos/app/file'],
  ['GET', '/namespaces/ns/repos/app/file', { ref: 'main', path: 'docs/a%2fb.md' }, '/namespaces/ns/repos/app/file'],
  // Path shape.
  ['GET', '/namespaces/ns/repos/%E0%A4%A', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/raw/%%2e%2e/x', undefined, 400],
  ['GET', '//namespaces//ns//repos', undefined, 400],
  ['GET', '/namespaces/ns/repos/app/', undefined, 400],
  ['GET', '@evil.example/namespaces', undefined, 400],
  ['GET', '/namespaces/ns#x', undefined, 400],
  ['GET', '/namespaces/ns/repos/app%2Ftokens', undefined, 400],
  // Names, hashes and routes.
  ['GET', '/namespaces/ns/repos/bad%20name', undefined, [400, 10_101]],
  ['GET', '/namespaces/-ns', undefined, [400, 10_101]],
  // Only `_default`, the default binding, is a namespace without a leading letter or digit.
  ['GET', '/namespaces/_other/repos', undefined, [400, 10_101]],
  ['GET', '/namespaces/ns/repos/app/commit/abc', undefined, [400, 10_100]],
  ['GET', '/namespaces/ns/repos/app/log/extra', undefined, 404],
  ['DELETE', '/namespaces/ns/repos/app/log', undefined, 404],
  ['GET', '/namespaces/ns/other', undefined, 404],
  // Other spellings of a route are that route, sent one way.
  ['DELETE', '/namespaces/ns/%74okens/t1', undefined, '/namespaces/ns/tokens/t1'],
  ['GET', '/namespaces/ns/repos/%61pp', undefined, '/namespaces/ns/repos/app'],
  ['GET', '/namespaces/ns/repos/app/raw/feature%2Fx/docs/a%25.md', undefined, '/namespaces/ns/repos/app/raw/feature%2Fx/docs/a%25.md'],
];

describe('Artifacts routes', () => {
  it('every route is spelt one way and reads back as itself, and every method in ROUTE_METHODS has a route', () => {
    const ns = ['namespaces', 'acme.agents'];
    const repo = [...ns, 'repos', 'app_1.x-y'];
    const routes: Array<[TransportRequest['method'], ArtifactsRoute, Array<string>, string?]> = [
      ['GET', { resource: 'namespaces' }, ['namespaces']],
      ['POST', { resource: 'namespaces' }, ['namespaces']],
      ['GET', { resource: 'namespace', namespace: 'acme.agents' }, ns],
      ['DELETE', { resource: 'namespace', namespace: 'acme.agents' }, ns],
      ['GET', { resource: 'repos', namespace: 'acme.agents' }, [...ns, 'repos']],
      ['POST', { resource: 'repos', namespace: 'acme.agents' }, [...ns, 'repos']],
      ['POST', { resource: 'tokens', namespace: 'acme.agents' }, [...ns, 'tokens']],
      ['DELETE', { resource: 'tokens', namespace: 'acme.agents', tokenId: 'tok 1' }, [...ns, 'tokens', 'tok 1']],
      ['GET', { resource: 'tokens', ...scope }, [...repo, 'tokens']],
      ['GET', { resource: 'repo', ...scope }, repo],
      ['DELETE', { resource: 'repo', ...scope }, repo],
      ['POST', { resource: 'fork', ...scope }, [...repo, 'fork']],
      ['POST', { resource: 'import', ...scope }, [...repo, 'import']],
      ['POST', { resource: 'from-template', ...scope }, [...repo, '_sdk', 'from-template']],
      ['GET', { resource: 'log', ...scope }, [...repo, 'log']],
      ['GET', { resource: 'file', ...scope }, [...repo, 'file']],
      ['GET', { resource: 'refs', ...scope }, [...repo, '_sdk', 'refs']],
      ['GET', { resource: 'paths', ...scope }, [...repo, '_sdk', 'paths']],
      ['GET', { resource: 'commit', ...scope, hash }, [...repo, 'commit', hash]],
      ['GET', { resource: 'tree', ...scope, hash }, [...repo, 'tree', hash]],
      ['GET', { resource: 'blob', ...scope, hash }, [...repo, 'blob', hash]],
      ['GET', { resource: 'raw', ...scope, ref: 'feature/x', filePath: 'docs/100% done.md' }, [...repo, 'raw', 'feature/x'], 'docs/100% done.md'],
      ['GET', { resource: 'file', namespace: '_default', repo: 'app' }, ['namespaces', '_default', 'repos', 'app', 'file']],
    ];
    for (const [method, route, segments, filePath] of routes) {
      const path = artifactsPath(segments, filePath);
      expect(parseArtifactsRequest({ method, path })).toEqual({ ...route, method, path });
    }
    // `authorize` rule maps have a key for each of these; the router takes no other (`takes` in routes.ts).
    const listed = Object.entries(ROUTE_METHODS).flatMap(([resource, methods]) => methods.map((method) => `${method} ${resource}`));
    expect(new Set(routes.map(([method, route]) => `${method} ${route.resource}`))).toEqual(new Set(listed));
  });

  it.each(ROUTE_CASES)('%s %s %o: %o', (method, path, query, expected) => {
    const parsed = parseArtifactsRequest({ method, path, query });
    if (typeof expected === 'string') {
      expect(parsed).toMatchObject({ path: expected });
    } else {
      const [status, code] = typeof expected === 'number' ? [expected] : expected;
      expect(parsed).toMatchObject({ _tag: expect.any(String), status });
      expect(parsed).toHaveProperty('code', code);
    }
  });

  it('the binding, mock and REST transports and the proxy refuse what the parser refuses, sending nothing', async () => {
    const fetch = vi.fn(async () => Response.json({ success: true, errors: [], messages: [], result: {} }));
    const get = vi.fn<ArtifactsWorkerBinding['get']>();
    const binding: Partial<ArtifactsWorkerBinding> = { get };
    const transports = {
      binding: createBindingTransport({ namespaces: { ns: binding as ArtifactsWorkerBinding } }),
      mock: createMockArtifactsTransport({ latencyMs: 0 }),
      cloudflare: createCloudflareTransport({ accountId: 'a', apiToken: 't', fetch }),
    };
    const proxy = createArtifactsHandler({ accountId: 'a', apiToken: 't', fetch, authorize: allowAll });
    const wrong: Array<string> = [];
    for (const [method, path, query, expected] of ROUTE_CASES) {
      if (typeof expected === 'string') {
        continue;
      }
      const [status, code = 0] = typeof expected === 'number' ? [expected] : expected;
      for (const [name, transport] of Object.entries(transports)) {
        const error: unknown = await transport.request({ method, path, query }).then(() => null, (error_: unknown) => error_);
        if (!(error instanceof Error && 'status' in error && error.status === status && ('code' in error ? error.code : undefined) === (code || undefined))) {
          wrong.push(`${name} ${method} ${path} ${JSON.stringify(query)}`);
        }
      }
      // A URL resolves a whole `%2e%2e` segment before any handler sees it.
      const url = new URL(`https://x.test${path}`);
      if (path.startsWith('/') && !path.includes('#') && url.pathname === path) {
        const search = new URLSearchParams(Object.entries(query ?? {}).map(([key, value]) => [key, String(value)]));
        const res = await proxy(new Request(`${url.href}${query ? `?${search}` : ''}`, { method }));
        const body: { errors: Array<{ code: number }> } = await res.json();
        if (res.status !== (status === 404 ? 400 : status) || body.errors[0]?.code !== code) {
          wrong.push(`proxy ${method} ${path} ${JSON.stringify(query)}: ${res.status} ${body.errors[0]?.code}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('a non-hash on /tree/ returns an actionable 400 pointing at listCommits and treeHash', () => {
    const parsed = parseArtifactsRequest({ method: 'GET', path: '/namespaces/ns/repos/app/tree/main' });
    expect(parsed).toMatchObject({
      status: 400,
      code: 10_100,
      message: expect.stringContaining('commit.treeHash'),
    });
  });
});
