import { createArtifactsError } from '@cloudflare/artifacts';
import type {
  ArtifactToken,
  ArtifactsTransport,
  CreateTokenResult,
  TransportRequest,
  TransportResponse,
} from '@cloudflare/artifacts';
import type { CreateTokenWire } from '@cloudflare/artifacts/server';

const TOKEN_LIST_RE = /^\/namespaces\/([^/]+)\/repos\/([^/]+)\/tokens$/;
const TOKEN_CREATE_RE = /^\/namespaces\/([^/]+)\/tokens$/;
const TOKEN_REVOKE_RE = /^\/namespaces\/([^/]+)\/tokens\/([^/]+)$/;

/**
 * This app is a demo, so it never mints or lists real tokens, even with a
 * live proxy: token routes are answered here with fake values, and the
 * one-time `token` that create, import and fork return is dropped. A real
 * app mints tokens on its server, after `authorize` has checked the user.
 */
export function withDemoTokens(transport: ArtifactsTransport): ArtifactsTransport {
  const tokens = new Map<string, Array<ArtifactToken>>();
  const tokenRepo = new Map<string, string>();
  let seq = 0;

  return {
    ...transport,
    async request<T = unknown>(req: TransportRequest): Promise<TransportResponse<T>> {
      const list = TOKEN_LIST_RE.exec(req.path);
      if (list && req.method === 'GET') {
        const key = `${list[1]}/${list[2]}`;
        const state = req.query?.state;
        const all = tokens.get(key) ?? [];
        const data = state === 'all' ? all : all.filter((t) => t.state === (state ?? 'active'));
        return { data: data as T };
      }
      const create = TOKEN_CREATE_RE.exec(req.path);
      if (create && req.method === 'POST') {
        const body = req.body as CreateTokenWire;
        const key = `${create[1]}/${body.repo}`;
        const id = `demo-token-${++seq}`;
        const scope = body.scope ?? 'write';
        const expires_at = new Date(Date.now() + (body.ttl ?? 86_400) * 1000).toISOString();
        tokens.set(key, [
          { id, scope, state: 'active', created_at: new Date().toISOString(), expires_at },
          ...(tokens.get(key) ?? []),
        ]);
        tokenRepo.set(id, key);
        const result: CreateTokenResult = { id, plaintext: `art_v2_demo_xxxx_${seq}_not_a_real_token`, scope, expires_at };
        return { data: result as T };
      }
      const revoke = TOKEN_REVOKE_RE.exec(req.path);
      if (revoke && req.method === 'DELETE') {
        const id = decodeURIComponent(revoke[2] ?? '');
        const key = tokenRepo.get(id) ?? '';
        const list = tokens.get(key);
        if (!list?.some((t) => t.id === id)) {
          throw createArtifactsError(`Token "${id}" not found`, 404, [{ code: 10_200, message: 'not found' }]);
        }
        tokens.set(key, list.map((t) => (t.id === id ? { ...t, state: 'revoked' } : t)));
        return { data: { id } as T };
      }
      const res = await transport.request<T>(req);
      if (req.method === 'POST' && res.data && typeof res.data === 'object' && 'token' in res.data) {
        const { token: _dropped, ...rest } = res.data;
        return { ...res, data: rest as T };
      }
      return res;
    },
  };
}
