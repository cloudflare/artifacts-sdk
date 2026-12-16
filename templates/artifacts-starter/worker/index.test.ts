import type { ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';
import { afterEach, expect, it, vi } from 'vitest';
import { NAMESPACE } from '../src/namespace';
import worker from './index';

const AUD = 'aud-1';
const TEAM = 'https://team.example.com';

function base64Url(bytes: Uint8Array | string): string {
  const binary = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** A signed Access JWT, with the certs endpoint that verifies it stubbed on `fetch`. */
async function signedJwt(email: string) {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  vi.stubGlobal('fetch', async () => Response.json({ keys: [{ kid: 'k1', n: jwk.n, e: jwk.e }] }));
  const header = base64Url(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
  const payload = base64Url(JSON.stringify({ aud: [AUD], iss: TEAM, exp: Date.now() / 1000 + 600, email }));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

const artifacts: ArtifactsWorkerBinding = {
  list: async () => ({ repos: [], total: 0 }),
  get: vi.fn(),
  create: vi.fn(),
  import: vi.fn(),
  delete: vi.fn(),
};

const env = {
  ARTIFACTS: artifacts,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
};

const listRepos = (jwt?: string) =>
  new Request(`https://starter.example.com/api/artifacts/namespaces/${NAMESPACE}/repos`, {
    headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {},
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

it('serves repos only to a verified Access user, and fails closed with a 401 that says why', async () => {
  const off = await worker.fetch(listRepos(), env);
  expect(off.status).toBe(401);
  expect(await off.text()).toContain('not behind Cloudflare Access');

  const jwt = await signedJwt('alice@example.com');
  expect((await worker.fetch(listRepos(`${jwt.slice(0, -4)}AAAA`), env)).status).toBe(401);
  expect((await worker.fetch(listRepos(jwt), env)).status).toBe(200);
});
