import type { ArtifactsWorkerBinding, ArtifactsWorkerRepo } from '@cloudflare/artifacts/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './index';

const AUD = 'aud-1';

function base64Url(bytes: Uint8Array | string): string {
  const binary = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

let keyCount = 0;

/** A signed Access JWT, and the certs endpoint that verifies it. Each call is a new Access team, as the Worker keeps the certs it read. */
async function accessFor(email: string, expiresAt = Date.now() / 1000 + 600) {
  keyCount += 1;
  const kid = `k${keyCount}`;
  const team = `https://team-${keyCount}.example.com`;
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  const header = base64Url(JSON.stringify({ alg: 'RS256', kid }));
  const payload = base64Url(JSON.stringify({ aud: [AUD], iss: team, exp: expiresAt, email }));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`));
  const certs = vi.fn(async () => Response.json({ keys: [{ kid, n: jwk.n, e: jwk.e }] }));
  vi.stubGlobal('fetch', certs);
  return { jwt: `${header}.${payload}.${base64Url(new Uint8Array(signature))}`, certs, team };
}

function binding(): ArtifactsWorkerBinding {
  const info = { id: 'r1', name: 'app', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false };
  const repo: ArtifactsWorkerRepo = {
    info: async () => info, createToken: vi.fn(), listTokens: vi.fn(), revokeToken: vi.fn(), readCommit: vi.fn(),
    readTree: vi.fn(), readBlob: vi.fn(), readFile: vi.fn(), log: vi.fn(), fork: vi.fn(),
  };
  return { create: vi.fn(), list: vi.fn(), import: vi.fn(), delete: vi.fn(async () => true), get: async () => repo };
}

function envWith(artifacts: ArtifactsWorkerBinding, team: string, writers = '') {
  return {
    ARTIFACTS: artifacts,
    ARTIFACTS_NAMESPACE: 'ns',
    ACCESS_TEAM_DOMAIN: team,
    ACCESS_AUD: AUD,
    WRITERS: writers,
    ASSETS: { fetch: async () => new Response('app') },
  };
}

const readRepo = (jwt: string) =>
  new Request('https://explorer.example.com/api/artifacts/namespaces/ns/repos/app', { headers: { 'Cf-Access-Jwt-Assertion': jwt } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Explorer Worker', () => {
  it('a changed WRITERS takes effect on a warm isolate', async () => {
    const { jwt, team } = await accessFor('alice@example.com');
    const artifacts = binding();
    const env = (writers: string) => envWith(artifacts, team, writers);
    const deleteRepo = () =>
      new Request('https://explorer.example.com/api/artifacts/namespaces/ns/repos/app', {
        method: 'DELETE',
        headers: { 'Cf-Access-Jwt-Assertion': jwt },
      });

    expect((await worker.fetch(deleteRepo(), env('alice@example.com'))).status).toBe(200);
    expect((await worker.fetch(deleteRepo(), env('bob@example.com'))).status).toBe(403);
    expect(artifacts.delete).toHaveBeenCalledTimes(1);
  });

  it('reads the Access certs once, and checks expiry before fetching them', async () => {
    const { jwt, certs, team } = await accessFor('alice@example.com');
    const env = envWith(binding(), team);
    expect((await worker.fetch(readRepo(jwt), env)).status).toBe(200);
    expect((await worker.fetch(readRepo(jwt), env)).status).toBe(200);
    expect(certs).toHaveBeenCalledTimes(1);

    const expired = await accessFor('alice@example.com', Date.now() / 1000 - 1);
    expect((await worker.fetch(readRepo(expired.jwt), envWith(binding(), expired.team))).status).toBe(401);
    expect(expired.certs).not.toHaveBeenCalled();
  });

  it('no other site may frame the app', async () => {
    const page = await worker.fetch(new Request('https://explorer.example.com/'), envWith(binding(), 'https://team.example.com'));
    expect(page.headers.get('X-Frame-Options')).toBe('DENY');
    expect(page.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  });

  it('fails closed with a clear 401 when Access is off or the JWT is invalid', async () => {
    const artifacts = binding();
    const certs = vi.fn();
    vi.stubGlobal('fetch', certs);

    const noHeader = await worker.fetch(
      new Request('https://explorer.example.com/api/artifacts/namespaces/ns/repos/app'),
      envWith(artifacts, 'https://team.example.com')
    );
    expect(noHeader.status).toBe(401);
    expect(await noHeader.text()).toContain('not behind Cloudflare Access');
    expect(certs).not.toHaveBeenCalled();

    const badJwt = await worker.fetch(readRepo('not.a.jwt'), envWith(artifacts, 'https://team.example.com'));
    expect(badJwt.status).toBe(401);
    expect(await badJwt.text()).toContain('Sign in through Cloudflare Access');
    expect(certs).not.toHaveBeenCalled();

    const { jwt, team } = await accessFor('alice@example.com');
    const tampered = `${jwt.slice(0, -4)}AAAA`;
    const badSig = await worker.fetch(readRepo(tampered), envWith(artifacts, team));
    expect(badSig.status).toBe(401);
    expect(await badSig.text()).toContain('Sign in through Cloudflare Access');
  });
});
