/**
 * The backend for Artifacts Explorer's "Proxy" mode: serves the built app and
 * `/api/artifacts/*` from one Worker, so no CORS and no token in the browser.
 *
 * Put the Worker behind Cloudflare Access. `authorize` verifies the Access JWT
 * on every request: any signed-in user may read, and only `WRITERS` may change
 * anything (create, delete, fork).
 *
 * The Explorer is a demo, so this Worker never mints, lists or returns
 * repository tokens: token routes answer 403, and the handler drops the
 * one-time `token` that create, import and fork return (`returnRepoTokens`
 * is off). A real app mints tokens here, on the server, after `authorize` has
 * checked the user.
 */
import type { ArtifactsWorkerBinding } from '@cloudflare/artifacts/server';
import { createArtifactsHandler } from '@cloudflare/artifacts/server';
import type { AuthorizeResult, AuthorizeRules, ParsedArtifactsRoute } from '@cloudflare/artifacts/server';

interface Env {
  ARTIFACTS: ArtifactsWorkerBinding;
  /** The namespace the `ARTIFACTS` binding is bound to. */
  ARTIFACTS_NAMESPACE: string;
  /** Your Access team domain, e.g. `https://your-team.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN: string;
  /** The Access application's audience (AUD) tag. */
  ACCESS_AUD: string;
  /** Comma-separated emails that may make changes. */
  WRITERS: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** The handler and the env values `authorize` reads when it was built. */
let cached: { key: string; handler: (request: Request) => Promise<Response> } | undefined;

/**
 * One handler per isolate, built once so the paths route's cache (commits,
 * trees and each tree's file list, by hash) and, on the local simulator, its
 * refs() read tokens outlive a request, and rebuilt when an env value `authorize` reads changes. A removed
 * writer must not keep access on a warm isolate.
 */
function handlerFor(env: Env): (request: Request) => Promise<Response> {
  const key = JSON.stringify([env.ARTIFACTS_NAMESPACE, env.WRITERS, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD]);
  if (cached?.key !== key) {
    cached = {
      key,
      handler: createArtifactsHandler({
        namespaces: { [env.ARTIFACTS_NAMESPACE]: env.ARTIFACTS },
        basePath: '/api/artifacts',
        // The picker's list lives in src/config.ts; this only says which hosts it may import from.
        allowTemplateUrl: { hosts: ['github.com'] },
        // The repository list reads the namespace list. A binding only lists
        // the namespace it is bound to, so there is nothing to trim.
        filterNamespaces: (_request, namespaces) => namespaces,
        authorize: authorizeRules(env),
      }),
    };
  }
  return cached.handler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const api = new URL(request.url).pathname.startsWith('/api/artifacts/');
    const res = api ? await handlerFor(env)(request) : await env.ASSETS.fetch(request);
    // No other site may frame the app: a framed page could trick a writer
    // into clicking Fork or Delete. API responses keep the handler's CSP.
    const framed = new Response(res.body, res);
    framed.headers.set('X-Frame-Options', 'DENY');
    if (!api) {
      framed.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    }
    return framed;
  },
};

const noTokens = (): AuthorizeResult => ({ allowed: false, status: 403, message: 'This demo does not mint or list repository tokens' });

/**
 * One rule per route and method; the handler refuses (403) anything not
 * listed, so a route a later SDK adds stays off until it gets a rule here.
 */
function authorizeRules(env: Env): AuthorizeRules {
  const read = signedIn(env, false);
  const write = signedIn(env, true);
  return {
    // The repository list reads the namespace list (trimmed by `filterNamespaces`).
    namespaces: { GET: signedIn(env, false, { anyNamespace: true }), POST: false },
    namespace: { GET: read, DELETE: write },
    repos: { GET: read, POST: write },
    repo: { GET: read, DELETE: write },
    tokens: { GET: noTokens, POST: noTokens, DELETE: noTokens },
    fork: { POST: write },
    import: false,
    'from-template': { POST: write },
    log: { GET: read },
    refs: { GET: read },
    paths: { GET: read },
    commit: { GET: read },
    tree: { GET: read },
    blob: { GET: read },
    file: { GET: read },
    raw: { GET: read },
  };
}

/** A rule that lets through a signed-in Access user in the bound namespace (or any, for the namespace list), and with `write`, only `WRITERS`. */
function signedIn(env: Env, write: boolean, { anyNamespace = false } = {}) {
  return async (request: Request, route: ParsedArtifactsRoute): Promise<AuthorizeResult> => {
    const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
    if (!jwt) {
      // Access adds this header to every request it lets through, so none means Access is off.
      return {
        allowed: false,
        status: 401,
        message:
          'This Worker is not behind Cloudflare Access. Turn it on in Workers & Pages > your Worker > Access, then set ACCESS_TEAM_DOMAIN and ACCESS_AUD.',
      };
    }
    const email = await verifyAccessJwt(jwt, env);
    if (!email) {
      return { allowed: false, status: 401, message: 'Sign in through Cloudflare Access' };
    }
    if (!anyNamespace && route.namespace !== env.ARTIFACTS_NAMESPACE) {
      return { allowed: false, status: 403, message: 'Unknown namespace' };
    }
    const writers = env.WRITERS.split(',').map((w) => w.trim().toLowerCase());
    if (write && !writers.includes(email.toLowerCase())) {
      return { allowed: false, status: 403, message: 'Read-only access' };
    }
    return true;
  };
}

interface AccessClaims {
  audiences: Array<string>;
  issuer: string;
  expiresAt: number;
  email: string;
}

/** Checks the Access JWT's RS256 signature, audience, issuer and expiry. Returns the email, or null. */
async function verifyAccessJwt(token: string | null, env: Env): Promise<string | null> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return null;
  }
  const [header64, payload64, signature64] = token?.split('.') ?? [];
  if (!header64 || !payload64 || !signature64) {
    return null;
  }
  const kid = parseRs256KeyId(header64);
  const claims = parseClaims(payload64);
  const signature = bytesOrNull(signature64);
  // The cheap checks first: a malformed, expired or foreign token costs no
  // certs request and no RSA work.
  const fresh = claims !== null && claims.expiresAt * 1000 > Date.now();
  const ours = claims !== null && claims.audiences.includes(env.ACCESS_AUD) && claims.issuer === env.ACCESS_TEAM_DOMAIN;
  if (!kid || !claims || !signature || !fresh || !ours || token?.split('.').length !== 3) {
    return null;
  }
  const jwk = findRsaKey(await accessCerts(env.ACCESS_TEAM_DOMAIN, false), kid) ?? findRsaKey(await accessCerts(env.ACCESS_TEAM_DOMAIN, true), kid);
  if (!jwk) {
    return null;
  }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${header64}.${payload64}`));
  return valid ? claims.email : null;
}

/** How long the Access signing keys are kept, and how soon an unknown `kid` may fetch them again (key rotation). */
const CERTS_TTL_MS = 5 * 60_000;
const CERTS_REFRESH_MS = 30_000;

let certs: { team: string; fetchedAt: number; keys: Promise<AccessCerts | null> } | undefined;

/** The team's signing keys, fetched once per isolate and shared by requests in flight. A failed fetch is not kept. */
function accessCerts(team: string, unknownKid: boolean): Promise<AccessCerts | null> {
  const age = certs?.team === team ? Date.now() - certs.fetchedAt : Infinity;
  if (certs && age <= (unknownKid ? CERTS_REFRESH_MS : CERTS_TTL_MS)) {
    return certs.keys;
  }
  const entry = {
    team,
    fetchedAt: Date.now(),
    keys: fetch(`${team}/cdn-cgi/access/certs`)
      .then(async (res) => (res.ok ? accessCertsOf(await res.json()) : null))
      .catch(() => null),
  };
  certs = entry;
  void entry.keys.then((keys) => {
    if (keys === null && certs === entry) {
      certs = undefined;
    }
  });
  return entry.keys;
}

function bytesOrNull(input: string): Uint8Array<ArrayBuffer> | null {
  try {
    return base64UrlBytes(input);
  } catch {
    return null;
  }
}

function parseRs256KeyId(header64: string): string | null {
  const header = decodeJwtPart(header64);
  if (!header || !('alg' in header) || !('kid' in header)) {
    return null;
  }
  return header.alg === 'RS256' && typeof header.kid === 'string' ? header.kid : null;
}

function parseClaims(payload64: string): AccessClaims | null {
  const payload = decodeJwtPart(payload64);
  if (!payload || !('aud' in payload) || !('iss' in payload) || !('exp' in payload) || !('email' in payload)) {
    return null;
  }
  const { aud, iss, exp, email } = payload;
  const audiences = (Array.isArray(aud) ? aud : [aud]).filter((a): a is string => typeof a === 'string');
  if (typeof iss !== 'string' || typeof exp !== 'number' || typeof email !== 'string') {
    return null;
  }
  return { audiences, issuer: iss, expiresAt: exp, email };
}

/** The `keys` of an Access certs response. */
interface AccessCerts {
  keys: Array<unknown>;
}

function accessCertsOf(body: unknown): AccessCerts | null {
  return typeof body === 'object' && body !== null && 'keys' in body && Array.isArray(body.keys) ? { keys: body.keys } : null;
}

function findRsaKey(certs: AccessCerts | null, kid: string): JsonWebKey | null {
  for (const entry of certs?.keys ?? []) {
    if (typeof entry !== 'object' || entry === null || !('kid' in entry) || !('n' in entry) || !('e' in entry)) {
      continue;
    }
    if (entry.kid === kid && typeof entry.n === 'string' && typeof entry.e === 'string') {
      return { kty: 'RSA', alg: 'RS256', n: entry.n, e: entry.e };
    }
  }
  return null;
}

function base64UrlBytes(input: string): Uint8Array<ArrayBuffer> {
  const binary = atob(input.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** The object in one JWT part, or null when it does not decode to one. */
function decodeJwtPart(input: string): object | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64UrlBytes(input)));
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
