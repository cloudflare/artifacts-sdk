import { createArtifactsHandler } from '@cloudflare/artifacts/server';
import type { AuthorizeResult, AuthorizeRules, ParsedArtifactsRoute } from '@cloudflare/artifacts/server';
import { createMockArtifactsTransport } from '@cloudflare/artifacts/mock';
import { SCENARIO_REPOS } from './fixtures';

/** Demo users. A real app resolves these from its own session (cookie, JWT, Access). */
export const SCENARIO_USERS = {
  alice: { namespaces: ['tenant-a'], canMutate: true },
  bob: { namespaces: ['tenant-b'], canMutate: false },
  ops: { namespaces: ['tenant-a', 'tenant-b'], canMutate: true },
} as const satisfies Record<string, { namespaces: ReadonlyArray<string>; canMutate: boolean }>;

export type ScenarioUser = keyof typeof SCENARIO_USERS;

function isScenarioUser(value: string | null): value is ScenarioUser {
  return value !== null && value in SCENARIO_USERS;
}

/**
 * Who is calling. A demo identity, not a credential: a real app reads its own
 * session (cookie, JWT, Access) on the server and never ships a token in
 * browser code.
 */
export const SCENARIO_USER_HEADER = 'X-Demo-User';

/** A rule that lets the demo user in for `route.namespace` (or, with two namespaces, the account-wide list), and with `write`, only users who may mutate. */
function asUser(write: boolean) {
  return (request: Request, route: ParsedArtifactsRoute): AuthorizeResult => {
    const name = request.headers.get(SCENARIO_USER_HEADER);
    if (!isScenarioUser(name)) {
      return { allowed: false, status: 401, message: 'Sign in to view repositories' };
    }
    const user = SCENARIO_USERS[name];
    // Account-level routes (list or create namespaces) span every tenant.
    if (!route.namespace && user.namespaces.length < 2) {
      return { allowed: false, status: 403, message: `${name} cannot list account namespaces` };
    }
    if (route.namespace && !(user.namespaces as ReadonlyArray<string>).includes(route.namespace)) {
      return { allowed: false, status: 403, message: `${name} cannot access ${route.namespace}` };
    }
    if (write && !user.canMutate) {
      return { allowed: false, status: 403, message: `${name} has read-only access` };
    }
    return true;
  };
}

const read = asUser(false);
const write = asUser(true);

/** One rule per route and method; the handler refuses (403) anything not listed. */
const authorize: AuthorizeRules = {
  namespaces: { GET: read, POST: write },
  namespace: { GET: read, DELETE: write },
  repos: { GET: read, POST: write },
  repo: { GET: read, DELETE: write },
  tokens: { GET: read, POST: write, DELETE: write },
  fork: { POST: write },
  import: { POST: write },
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

/**
 * `x-fault: flaky` fails the first two attempts of each GET with 503, then succeeds.
 * `x-fault: down` fails every GET with 503.
 */
function createFaultInjector() {
  const attempts = new Map<string, number>();
  return (request: Request): Response | null => {
    const fault = request.headers.get('x-fault');
    if ((fault !== 'flaky' && fault !== 'down') || request.method !== 'GET') {
      return null;
    }
    const key = `${request.headers.get('x-fault-run') ?? ''}:${request.url}`;
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);
    if (fault === 'down' || count <= 2) {
      return Response.json(
        { success: false, errors: [{ code: 503, message: 'Injected 503' }], result: null },
        { status: 503 }
      );
    }
    return null;
  };
}

export const SCENARIO_API_BASE = '/api/artifacts';

/** Builds the scenario backend: fixtures → mock transport → real `createArtifactsHandler`. */
export function createScenarioHandler() {
  const transport = createMockArtifactsTransport({
    latencyMs: 0,
    includeDefaultData: false,
    repos: SCENARIO_REPOS,
  });
  const handler = createArtifactsHandler({
    transport,
    basePath: SCENARIO_API_BASE,
    // The `ops` admin may list namespaces; `authorize` still denies tenant users.
    allowAccountRoutes: true,
    authorize,
  });
  const injectFault = createFaultInjector();
  const requestLog: Array<{ method: string; path: string; status: number }> = [];

  return {
    requestLog,
    async fetch(request: Request): Promise<Response> {
      const delay = Number(request.headers.get('x-latency-ms') ?? 0);
      if (delay > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
        });
      }
      const response = injectFault(request) ?? (await handler(request));
      requestLog.push({ method: request.method, path: new URL(request.url).pathname, status: response.status });
      return response;
    },
  };
}
