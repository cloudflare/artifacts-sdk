/**
 * The Cloudflare Access check. Workers with static assets don't get
 * `ctx.access`, so this verifies the `Cf-Access-Jwt-Assertion` header itself.
 */

export interface AccessEnv {
  /** Your Access team domain, e.g. `https://your-team.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN: string;
  /** The Access application's audience (AUD) tag. */
  ACCESS_AUD: string;
}

/** `true` for a request with a verified Access JWT for this app, else the 401 to answer. */
export async function requireAccess(request: Request, env: AccessEnv): Promise<true | { allowed: false; status: 401; message: string }> {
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
  if (!(await verifyAccessJwt(jwt, env))) {
    return { allowed: false, status: 401, message: 'Sign in through Cloudflare Access' };
  }
  return true;
}

interface AccessClaims {
  audiences: Array<string>;
  issuer: string;
  expiresAt: number;
  email: string;
}

/** Checks the Access JWT's RS256 signature, audience, issuer and expiry. Returns the email, or null. */
async function verifyAccessJwt(token: string, env: AccessEnv): Promise<string | null> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return null;
  }
  const parts = token.split('.');
  const [header64, payload64, signature64] = parts;
  if (parts.length !== 3 || !header64 || !payload64 || !signature64) {
    return null;
  }
  const kid = parseRs256KeyId(header64);
  const claims = parseClaims(payload64);
  const signature = bytesOrNull(signature64);
  // The cheap checks first: a malformed, expired or foreign token costs no
  // certs request and no RSA work.
  const fresh = claims !== null && claims.expiresAt * 1000 > Date.now();
  const ours = claims !== null && claims.audiences.includes(env.ACCESS_AUD) && claims.issuer === env.ACCESS_TEAM_DOMAIN;
  if (!kid || !claims || !signature || !fresh || !ours) {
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

function findRsaKey(keys: AccessCerts | null, kid: string): JsonWebKey | null {
  for (const entry of keys?.keys ?? []) {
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
