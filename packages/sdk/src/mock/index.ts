import { isBinaryContent, sortTreeEntries } from '../diff.js';
import { createArtifactsError, overBudget } from '../errors.js';
import type { OverBudget } from '../errors.js';
import { readFilePathsQuery, routeCapMessage } from '../file-paths-route.js';
import { assertKnownOptions } from '../options.js';
import { NAMESPACE_NAME_RE, REPO_NAME_RE } from '../paths.js';
import type { ArtifactsError } from '../errors.js';
import { TEMPLATE_NEEDS_ALLOW_LIST } from '../refs.js';
import { matchesRepoSearch, normalizeSearchTerm } from '../repo-search.js';
import { DEFAULT_NAMESPACE, parseArtifactsRequest } from '../routes.js';
import { pageOfTokens } from '../binding.js';
import type { ArtifactsTransport, TransportRequest, TransportResponse } from '../transport.js';
import type {
  ArtifactCommitWire,
  ArtifactNamespace,
  ArtifactRefs,
  ArtifactRepo,
  ArtifactToken,
  ArtifactTreeEntry,
  CreateNamespaceParams,
  FileTreeOptions,
  TreeTarget,
  CreateRepoWire,
  CreateRepoResult,
  CreatedTokenSecret,
  CreateTokenWire,
  CreateTokenResultWire,
  ForkRepoWire,
  ForkRepoResult,
  ImportRepoWire,
} from '../types.js';

/** Real remotes look like `https://<account-id>.artifacts.cloudflare.net/git/<ns>/<repo>.git`. */
const MOCK_GIT_BASE = 'https://mock-account.artifacts.cloudflare.net/git';

const hexPart = (n: number) => n.toString(16).padStart(8, '0');

/** Deterministic 40-char pseudo-SHA-1 hash for mock Git objects. */
function fakeSha(seed: string): string {
  let h1 = 0x81_1c_9d_c5;
  let h2 = 0x01_00_01_93;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01_00_01_93) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85_eb_ca_6b) >>> 0;
  }
  const h3 = Math.imul(h1 ^ h2, 0xc2_b2_ae_35) >>> 0;
  const h4 = Math.imul(h2 ^ 0xde_ad_be_ef, 0x27_d4_eb_2d) >>> 0;
  const h5 = Math.imul(h3 ^ h4, 0x16_56_67_b1) >>> 0;
  return hexPart(h1) + hexPart(h2) + hexPart(h3) + hexPart(h4) + hexPart(h5);
}

interface MockRepoStore {
  meta: ArtifactRepo;
  commits: Array<ArtifactCommitWire>;
  trees: Map<string, Array<ArtifactTreeEntry>>;
  blobs: Map<string, Uint8Array>;
  /** Snapshot of filePath -> blobHash per commit hash. */
  filesByRef: Map<string, Map<string, string>>;
  /** Branch names -> commit hash. Like the real API, `HEAD` is not a ref here. */
  branches: Map<string, string>;
  tags: Map<string, string>;
  /** The branch git `HEAD` points to, which may differ from `meta.default_branch`. */
  head: string;
  tokens: Array<ArtifactToken>;
}

interface BuiltTreeResult {
  rootTreeHash: string;
  pathToBlob: Map<string, string>;
}

function buildTreeObjects(
  files: Record<string, string | Uint8Array>,
  trees: Map<string, Array<ArtifactTreeEntry>>,
  blobs: Map<string, Uint8Array>
): BuiltTreeResult {
  const encoder = new TextEncoder();
  const pathToBlob = new Map<string, string>();

  interface DirNode {
    dirs: Map<string, DirNode>;
    files: Map<string, { hash: string; mode: string }>;
  }

  const root: DirNode = { dirs: new Map(), files: new Map() };

  for (const [filePath, raw] of Object.entries(files)) {
    const bytes = typeof raw === 'string' ? encoder.encode(raw) : raw;
    const hash = fakeSha(`blob:${bytes.byteLength}:${typeof raw === 'string' ? raw : bytes.join(',')}`);
    blobs.set(hash, bytes);
    pathToBlob.set(filePath, hash);

    const segments = filePath.split('/').filter(Boolean);
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const dirName = segments[i];
      if (!dirName) {
        continue;
      }
      let child = node.dirs.get(dirName);
      if (!child) {
        child = { dirs: new Map(), files: new Map() };
        node.dirs.set(dirName, child);
      }
      node = child;
    }
    const fileName = segments.at(-1);
    if (fileName) {
      node.files.set(fileName, { hash, mode: '100644' });
    }
  }

  function serializeDir(dir: DirNode): string {
    const entries: Array<ArtifactTreeEntry> = [];
    for (const [name, child] of dir.dirs) {
      const childHash = serializeDir(child);
      // Git stores folders as `40000`, with no leading zero, and Artifacts sends that.
      entries.push({ name, mode: '40000', hash: childHash, type: 'tree' });
    }
    for (const [name, file] of dir.files) {
      entries.push({ name, mode: file.mode, hash: file.hash, type: 'blob' });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const treeHash = fakeSha(
      'tree:' + entries.map((e) => `${e.mode}:${e.name}:${e.hash}`).join('|')
    );
    trees.set(treeHash, entries);
    return treeHash;
  }

  return { rootTreeHash: serializeDir(root), pathToBlob };
}

function seedCheckoutApp(): MockRepoStore {
  const v1Files = {
    'README.md': `# Agent Checkout App

Minimal Cloudflare Worker + React checkout prototype generated in an agent sandbox.

## Scripts

\`\`\`bash
pnpm dev
pnpm test
\`\`\`
`,
    'package.json': JSON.stringify(
      {
        name: 'agent-checkout-app',
        version: '0.1.0',
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build', test: 'vitest run' },
        dependencies: { react: '^19.2.0', 'react-dom': '^19.2.0' },
      },
      null,
      2
    ) + '\n',
    'src/pricing.ts': `export interface CartItem {
  sku: string;
  name: string;
  unitCents: number;
  quantity: number;
}

export function calculateSubtotal(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + item.unitCents * item.quantity, 0);
}

export function formatUsd(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,
    'src/worker.ts': `import { calculateSubtotal, type CartItem } from './pricing';

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/quote' && request.method === 'POST') {
      const items = (await request.json()) as CartItem[];
      const subtotalCents = calculateSubtotal(items);
      return Response.json({ subtotalCents, totalCents: subtotalCents });
    }
    return new Response('Not found', { status: 404 });
  },
};
`,
    'src/legacy-tax.ts': `// Replaced by region-aware tax table in commit 2
export function estimateFlatTax(subtotalCents: number): number {
  return Math.round(subtotalCents * 0.08);
}
`,
  };

  const { 'src/legacy-tax.ts': _removedLegacyTax, ...v1WithoutLegacy } = v1Files;
  const v2Files = {
    ...v1WithoutLegacy,
    'src/pricing.ts': `export interface CartItem {
  sku: string;
  name: string;
  unitCents: number;
  quantity: number;
}

export interface PromoCode {
  code: string;
  percentOff: number;
}

export function calculateSubtotal(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + item.unitCents * item.quantity, 0);
}

export function applyPromo(subtotalCents: number, promo?: PromoCode | null): number {
  if (!promo || promo.percentOff <= 0) return subtotalCents;
  const clamped = Math.min(promo.percentOff, 90);
  return Math.max(0, Math.round(subtotalCents * (1 - clamped / 100)));
}

export function formatUsd(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,
    'src/tax.ts': `const TAX_RATES: Record<string, number> = {
  US_CA: 0.0825,
  US_NY: 0.08875,
  US_TX: 0.0625,
  EU_DE: 0.19,
};

export function calculateTax(subtotalCents: number, region: string): number {
  const rate = TAX_RATES[region] ?? 0;
  return Math.round(subtotalCents * rate);
}
`,
    'src/worker.ts': `import { applyPromo, calculateSubtotal, type CartItem, type PromoCode } from './pricing';
import { calculateTax } from './tax';

interface QuoteRequest {
  items: CartItem[];
  region?: string;
  promo?: PromoCode | null;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/quote' && request.method === 'POST') {
      const body = (await request.json()) as QuoteRequest;
      const subtotalCents = calculateSubtotal(body.items);
      const discountedCents = applyPromo(subtotalCents, body.promo);
      const taxCents = calculateTax(discountedCents, body.region ?? 'US_CA');
      return Response.json({
        subtotalCents,
        discountedCents,
        taxCents,
        totalCents: discountedCents + taxCents,
      });
    }
    return new Response('Not found', { status: 404 });
  },
};
`,
  };


  const v3Files = {
    ...v2Files,
    'src/components/CheckoutSummary.tsx': `import { formatUsd, type CartItem } from '../pricing';

export interface CheckoutSummaryProps {
  items: CartItem[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

export function CheckoutSummary({
  items,
  subtotalCents,
  taxCents,
  totalCents,
}: CheckoutSummaryProps) {
  return (
    <section aria-label="Order summary">
      <h2>Order summary ({items.length} items)</h2>
      <dl>
        <div>
          <dt>Subtotal</dt>
          <dd>{formatUsd(subtotalCents)}</dd>
        </div>
        <div>
          <dt>Estimated tax</dt>
          <dd>{formatUsd(taxCents)}</dd>
        </div>
        <div>
          <dt>Total</dt>
          <dd><strong>{formatUsd(totalCents)}</strong></dd>
        </div>
      </dl>
    </section>
  );
}
`,
    'src/pricing.test.ts': `import { describe, expect, it } from 'vitest';
import { applyPromo, calculateSubtotal, formatUsd } from './pricing';

describe('pricing', () => {
  it('computes subtotal and promo discount', () => {
    const subtotal = calculateSubtotal([
      { sku: 'pro', name: 'Pro Seat', unitCents: 2500, quantity: 2 },
    ]);
    expect(subtotal).toBe(5000);
    expect(applyPromo(subtotal, { code: 'LAUNCH20', percentOff: 20 })).toBe(4000);
    expect(formatUsd(4000)).toBe('$40.00');
  });
});
`,
    'assets/badge.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="56" viewBox="0 0 220 56">
  <rect width="220" height="56" rx="12" fill="#f48120"/>
  <text x="110" y="34" font-family="Inter, system-ui, sans-serif" font-size="16" font-weight="600" fill="#ffffff" text-anchor="middle">Cloudflare Artifacts</text>
</svg>
`,
    'README.md': `# Agent Checkout App

Minimal Cloudflare Worker + React checkout prototype generated in an agent sandbox.

## Features

- Region-aware tax calculation (\`src/tax.ts\`)
- Promo code discounts with 90% safety clamp (\`src/pricing.ts\`)
- Accessible \`<CheckoutSummary />\` component

## Scripts

\`\`\`bash
pnpm dev
pnpm test
\`\`\`
`,
  };

  const now = Math.floor(Date.now() / 1000);
  const maya = { name: 'Maya Chen', email: 'maya@example.com' };
  const agent = { name: 'Demo Agent', email: 'agent@example.com' };
  const repo = buildFixtureRepo('acme-agents', 'agent-checkout-app', {
    description: 'Autonomous coding agent sandbox for checkout quote Worker + UI',
    commits: [
      { message: 'Initial scaffold for checkout quote Worker', author: maya, authoredAt: now - 86_400, files: v1Files },
      {
        message:
          'Support promo codes and region-aware tax table\n\nReplaces legacy flat 8% tax estimate with explicit per-region rates and adds applyPromo() with a 90% clamp.',
        author: agent,
        authoredAt: now - 5400,
        files: v2Files,
      },
      {
        message:
          'Add CheckoutSummary component, unit tests, and SVG badge\n\nAdds an accessible order summary component and vitest coverage for subtotal + promo math.',
        author: agent,
        authoredAt: now - 1200,
        files: v3Files,
      },
    ],
    // A branch that forked from commit 2 and never saw commit 3.
    branches: {
      'feature/gift-cards': {
        from: 1,
        commits: [
          {
            message: 'Redeem gift cards at checkout',
            author: maya,
            authoredAt: now - 3000,
            files: {
              ...v2Files,
              'src/gift-cards.ts': `export function redeemGiftCard(balanceCents: number, totalCents: number): number {
  return Math.max(0, totalCents - balanceCents);
}
`,
            },
          },
        ],
      },
    },
    tags: { 'v0.1.0': 0 },
  });
  const at = (seconds: number) => new Date((now + seconds) * 1000).toISOString();
  repo.meta = { ...repo.meta, id: 'repo_01j9checkout0001', source: 'git:https://example.com/checkout-starter.git' };
  repo.tokens = [
    { id: 'tok01activewrite', scope: 'write', state: 'active', created_at: at(-7200), expires_at: at(86_400 * 7) },
    { id: 'tok02activeread0', scope: 'read', state: 'active', created_at: at(-3600), expires_at: at(86_400 * 30) },
    { id: 'tok03revoked0000', scope: 'write', state: 'revoked', created_at: at(-86_400 * 3), expires_at: at(86_400 * 4) },
  ];
  return repo;
}

function seedEdgeAuthWorker(): MockRepoStore {
  const files = {
    'README.md': `# Edge Auth Worker\n\nJWT verification and Artifacts proxy middleware for multi-tenant customer UIs.\n`,
    'src/index.ts': `import { createArtifactsHandler } from '@cloudflare/artifacts/server';
import type { ParsedArtifactsRoute } from '@cloudflare/artifacts/server';

interface Env {
  CF_ACCOUNT_ID: string;
  CF_ARTIFACTS_TOKEN: string;
}

const inAcme = (_request: Request, route: ParsedArtifactsRoute) => route.namespace === 'acme-agents';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const handler = createArtifactsHandler({
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_ARTIFACTS_TOKEN,
      basePath: '/api/artifacts',
      // Reads in acme-agents only; anything not listed is refused.
      authorize: {
        namespaces: false, namespace: false, tokens: false, fork: false, import: false, 'from-template': false,
        repos: { GET: inAcme, POST: false },
        repo: { GET: inAcme, DELETE: false },
        log: { GET: inAcme }, refs: { GET: inAcme }, paths: { GET: inAcme }, commit: { GET: inAcme },
        tree: { GET: inAcme }, blob: { GET: inAcme }, file: { GET: inAcme }, raw: { GET: inAcme },
      },
    });
    return handler(request);
  },
};
`,
    'cloudflare.config.ts': `export default {
  name: 'edge-auth-worker',
  main: 'src/index.ts',
  compatibility_date: '2026-04-01',
};
`,
  };

  const now = Math.floor(Date.now() / 1000);
  const repo = buildFixtureRepo('acme-agents', 'edge-auth-worker', {
    description: 'Multi-tenant Artifacts proxy Worker template',
    readOnly: true,
    commits: [
      {
        message: 'Wire up createArtifactsHandler with read-only namespace rules',
        author: { name: 'Devon Park', email: 'devon@example.com' },
        authoredAt: now - 14_400,
        files,
      },
    ],
  });
  repo.meta = { ...repo.meta, id: 'repo_01j9edgeauth0002', created_at: new Date((now - 172_800) * 1000).toISOString() };
  return repo;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

/** The real `raw` route sniffs bytes, not extensions: any text, HTML and SVG included, is text/plain. */
function sniffContentType(bytes: Uint8Array): string {
  if (!isBinaryContent(bytes)) {return 'text/plain; charset=utf-8';}
  return PNG_MAGIC.every((byte, i) => bytes[i] === byte) ? 'image/png' : 'application/octet-stream';
}

/** Same error classes and codes as the real transports, so `name` and `_tag` match production. */
function mockError(message: string, status: number, code: number): ArtifactsError {
  return createArtifactsError(message, status, [{ code, message }]);
}

const SHA1_RE = /^[0-9a-f]{40}$/;

function requireSha(hash: string | undefined): string {
  if (!hash || !SHA1_RE.test(hash)) {
    throw mockError('Invalid SHA-1 hash', 400, 10_100);
  }
  return hash;
}

/** Short branch or tag names and full commit hashes resolve; `HEAD`, `refs/heads/…` and short hashes do not. Like git (`gitrevisions(7)`), an unqualified name prefers tags over branches. */
function resolveRef(repo: MockRepoStore, ref: string): string | undefined {
  if (SHA1_RE.test(ref)) {return repo.filesByRef.has(ref) ? ref : undefined;}
  return repo.tags.get(ref) ?? repo.branches.get(ref);
}

/** A 413 like the paths route's, in an error envelope like the mock's other errors. */
function mockOverBudget(budget: OverBudget, limits: Required<FileTreeOptions>): ArtifactsError {
  const error = overBudget(budget);
  const message = routeCapMessage(error, limits) ?? error.message;
  return mockError(message, 413, 0);
}

/**
 * The paths route as a proxy answers it: every file path under the target,
 * in the order the SDK's walk lists them, or a 413 past a limit.
 */
function mockFilePaths(repo: MockRepoStore, target: TreeTarget, limits: Required<FileTreeOptions>): Array<string> {
  const { maxDepth, maxEntries, maxTreeReads } = limits;
  const read = new Set<string>();
  const readTree = (hash: string) => {
    if (!read.has(hash)) {
      if (read.size >= maxTreeReads) {
        throw mockOverBudget({ what: 'This file tree', amount: `${maxTreeReads} tree reads`, option: 'maxTreeReads' }, limits);
      }
      read.add(hash);
    }
    const entries = repo.trees.get(hash);
    if (!entries) {
      throw mockError(`Tree "${hash}" not found`, 404, 10_200);
    }
    return sortTreeEntries(entries);
  };
  let root = typeof target === 'string' ? requireSha(target) : '';
  let prefix = '';
  if (typeof target !== 'string') {
    const ref = target.ref === undefined || target.ref === '' || target.ref === 'HEAD' ? repo.head : target.ref.replace(/^refs\/(heads|tags)\//, '');
    const commitHash = resolveRef(repo, ref);
    const commit = repo.commits.find((c) => c.hash === commitHash);
    if (!commit) {
      throw mockError(`Ref "${target.ref || 'HEAD'}" not found`, 404, 10_200);
    }
    root = commit.treeHash;
    const segments = (target.path ?? '').split('/').filter((segment) => segment !== '' && segment !== '.');
    prefix = segments.join('/');
    for (const segment of segments) {
      const entry = readTree(root).find((e) => e.name === segment);
      if (entry?.type !== 'tree') {
        throw entry ? invalidInput(`"${prefix}" is a file, not a folder`) : mockError(`Folder "${prefix}" not found`, 404, 10_200);
      }
      root = entry.hash;
    }
  }
  const paths: Array<string> = [];
  let entries = 0;
  const walk = (hash: string, dir: string, depth: number) => {
    const list = readTree(hash);
    entries += list.length;
    if (entries > maxEntries) {
      throw mockOverBudget({ what: 'This file tree', amount: `${maxEntries} entries`, option: 'maxEntries' }, limits);
    }
    for (const entry of list) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.type === 'tree') {
        if (depth >= maxDepth) {
          throw mockOverBudget({ what: 'Listing file paths', amount: `${maxDepth} folder levels`, option: 'maxDepth' }, limits);
        }
        walk(entry.hash, path, depth + 1);
      } else if (entry.type !== 'gitlink') {
        paths.push(path);
      }
    }
  };
  walk(root, prefix, 0);
  return paths;
}

/** Git advertises refs sorted by name (byte order). */
function sortedRefs(map: ReadonlyMap<string, string>): Array<{ name: string; hash: string }> {
  return [...map].map(([name, hash]) => ({ name, hash })).sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** A new repo's metadata: made now, with its own id and remote. */
function newMeta(ns: string, name: string, idSeed: string, fields: Partial<ArtifactRepo> = {}): ArtifactRepo {
  const now = new Date().toISOString();
  return {
    description: null,
    default_branch: 'main',
    last_push_at: null,
    source: null,
    read_only: false,
    ...fields,
    id: `repo_${fakeSha(idSeed).slice(0, 16)}`,
    name,
    created_at: now,
    updated_at: now,
    remote: `${MOCK_GIT_BASE}/${ns}/${name}.git`,
  };
}

/** Like production: `400 10101`. */
function requireValidRepoName(name: string | undefined): string {
  if (!name || !REPO_NAME_RE.test(name)) {
    throw mockError(`Invalid repo name "${name ?? ''}": start with a letter or digit, then letters, digits, ".", "_" or "-"`, 400, 10_101);
  }
  return name;
}

function invalidInput(message: string): ArtifactsError {
  return mockError(message, 400, 10_100);
}

export interface MockCommitFixture {
  message: string;
  author?: { name: string; email: string };
  /** Unix seconds. Defaults to one hour apart, ending now. */
  authoredAt?: number;
  /** The complete file set at this commit (path -> contents), not a delta. */
  files: Record<string, string | Uint8Array>;
}

export interface MockRepoFixture {
  description?: string;
  readOnly?: boolean;
  /** The branch `commits` are on, and where git `HEAD` points. Defaults to `defaultBranch`, then `main`. */
  branch?: string;
  /**
   * Stored `default_branch` metadata. Defaults to `branch`. Set it to another name to
   * reproduce an import whose `default_branch` differs from git `HEAD` (docs/artifacts-api.md, Refs).
   */
  defaultBranch?: string;
  /** Oldest first. */
  commits: Array<MockCommitFixture>;
  /** More branches. `from` is the index in `commits` (oldest first) each one forks from. */
  branches?: Record<string, { from: number; commits: Array<MockCommitFixture> }>;
  /** Tag name -> index in `commits`. */
  tags?: Record<string, number>;
}

export type MockLimitErrorCode =
  | 'OPS_LIMIT_EXCEEDED'
  | 'STORAGE_LIMIT_EXCEEDED'
  | 'REPO_COUNT_LIMIT_EXCEEDED'
  | 'RATE_LIMITED';

const MOCK_LIMIT_ERRORS = new Map<MockLimitErrorCode, { status: number; code: number; message: string }>([
  ['OPS_LIMIT_EXCEEDED', { status: 429, code: 10_307, message: 'Daily operation limit exceeded' }],
  ['STORAGE_LIMIT_EXCEEDED', { status: 403, code: 10_308, message: 'Account storage limit exceeded' }],
  ['REPO_COUNT_LIMIT_EXCEEDED', { status: 403, code: 10_309, message: 'Repository count limit exceeded' }],
  ['RATE_LIMITED', { status: 429, code: 10_403, message: 'Rate limit exceeded' }],
]);

export interface MockTransportOptions {
  /** Artificial latency in ms for realistic loading states. Defaults to 40ms. */
  latencyMs?: number;
  /** Extra repos keyed by namespace, then repo name. Missing namespaces are created. */
  repos?: Record<string, Record<string, MockRepoFixture>>;
  /** Seed the built-in `acme-agents` and `eu-sandboxes` data. Defaults to true. */
  includeDefaultData?: boolean;
  /**
   * The namespace served for `_default` (what `createArtifactsLoaders` sends
   * when no namespace is set, as `handleArtifacts({ binding })` does).
   * Defaults to the first seeded namespace (`acme-agents` with default data).
   */
  defaultNamespace?: string;
  /**
   * What `import` creates, keyed by the https URL (without `.git`). Other URLs
   * import a small built-in repo. `branch` is the remote's HEAD branch.
   */
  importSources?: Record<string, MockRepoFixture>;
  /**
   * How long an import blocks, in ms. Defaults to 0. Meanwhile, as in
   * production, every route on that repo answers `409 10302` with
   * `Retry-After: 5`, and the repo list leaves it out.
   */
  importDelayMs?: number;
  /**
   * Which secret field `POST …/tokens` sends on the wire: `'plaintext'` (default),
   * `'token'`, or `'both'`.
   */
  tokenResponseField?: 'plaintext' | 'token' | 'both';
  /**
   * Fail every request with an account quota or rate-limit error matching
   * Artifacts' REST and binding status/code (`OPS_LIMIT_EXCEEDED` 429 10307,
   * `STORAGE_LIMIT_EXCEEDED` 403 10308, `REPO_COUNT_LIMIT_EXCEEDED` 403 10309,
   * `RATE_LIMITED` 429 10403).
   */
  limitError?: MockLimitErrorCode;
}

const FIXTURE_AUTHOR = { name: 'Fixture Author', email: 'fixture@example.com' };

function buildFixtureRepo(namespace: string, name: string, fixture: MockRepoFixture): MockRepoStore {
  const trees = new Map<string, Array<ArtifactTreeEntry>>();
  const blobs = new Map<string, Uint8Array>();
  const filesByRef = new Map<string, Map<string, string>>();
  const head = fixture.branch ?? fixture.defaultBranch ?? 'main';
  const now = Math.floor(Date.now() / 1000);
  const total = fixture.commits.length;
  const commits: Array<ArtifactCommitWire> = [];

  /** Appends a chain of commits on top of `parent`; returns the hashes, oldest first. */
  const addChain = (
    label: string,
    chain: ReadonlyArray<MockCommitFixture>,
    parent: ArtifactCommitWire | undefined,
    defaultTime: (index: number) => number
  ): Array<ArtifactCommitWire> => {
    const added: Array<ArtifactCommitWire> = [];
    let previous = parent;
    chain.forEach((commit, index) => {
      const built = buildTreeObjects(commit.files, trees, blobs);
      const hash = fakeSha(`commit:${namespace}/${name}:${label ? `${label}:` : ''}${index}:${built.rootTreeHash}`);
      const at = commit.authoredAt ?? defaultTime(index);
      const author = commit.author ?? FIXTURE_AUTHOR;
      const wire: ArtifactCommitWire = {
        hash,
        treeHash: built.rootTreeHash,
        message: commit.message,
        author,
        committer: author,
        parents: previous ? [previous.hash] : [],
        authoredAt: at,
        committedAt: at,
      };
      commits.unshift(wire);
      filesByRef.set(hash, built.pathToBlob);
      added.push(wire);
      previous = wire;
    });
    return added;
  };

  // An empty label keeps the hashes main-line fixtures had before branches existed.
  const main = addChain('', fixture.commits, undefined, (index) => now - (total - 1 - index) * 3600);
  const branches = new Map<string, string>();
  const tip = main.at(-1);
  if (tip) {
    branches.set(head, tip.hash);
  }
  for (const [branchName, branch] of Object.entries(fixture.branches ?? {})) {
    const base = main[branch.from];
    if (!base) {
      throw new Error(`Mock fixture ${namespace}/${name}: branch ${branchName} forks from missing commit ${branch.from}`);
    }
    const added = addChain(branchName, branch.commits, base, (index) => base.committedAt + (index + 1) * 600);
    branches.set(branchName, added.at(-1)?.hash ?? base.hash);
  }
  const tags = new Map<string, string>();
  for (const [tagName, index] of Object.entries(fixture.tags ?? {})) {
    const target = main[index];
    if (target) {
      tags.set(tagName, target.hash);
    }
  }
  // Newest first, like the history the mock serves.
  commits.sort((a, b) => b.committedAt - a.committedAt);

  const createdAt = new Date((main[0]?.authoredAt ?? now) * 1000).toISOString();
  const updatedAt = new Date((tip?.authoredAt ?? now) * 1000).toISOString();
  return {
    meta: {
      id: `repo_${fakeSha(`repo:${namespace}/${name}`).slice(0, 16)}`,
      name,
      description: fixture.description ?? null,
      default_branch: fixture.defaultBranch ?? head,
      created_at: createdAt,
      updated_at: updatedAt,
      last_push_at: tip ? updatedAt : null,
      source: null,
      read_only: fixture.readOnly ?? false,
      remote: `${MOCK_GIT_BASE}/${namespace}/${name}.git`,
    },
    commits,
    trees,
    blobs,
    filesByRef,
    branches,
    tags,
    head,
    tokens: [],
  };
}

/**
 * Drops every commit, tree, blob and file map no branch or tag reaches, so a
 * shallow import or a default-branch-only fork serves only what it kept.
 */
function keepReachable(repo: MockRepoStore): void {
  const byHash = new Map(repo.commits.map((commit) => [commit.hash, commit]));
  const commits = new Set<string>();
  const pending = [...repo.branches.values(), ...repo.tags.values()];
  for (let hash = pending.pop(); hash !== undefined; hash = pending.pop()) {
    const commit = byHash.get(hash);
    if (commit && !commits.has(hash)) {
      commits.add(hash);
      pending.push(...commit.parents);
    }
  }
  const trees = new Map<string, Array<ArtifactTreeEntry>>();
  const blobs = new Map<string, Uint8Array>();
  const pendingTrees = repo.commits.flatMap((commit) => (commits.has(commit.hash) ? [commit.treeHash] : []));
  for (let hash = pendingTrees.pop(); hash !== undefined; hash = pendingTrees.pop()) {
    const entries = repo.trees.get(hash);
    if (entries && !trees.has(hash)) {
      trees.set(hash, entries);
      for (const entry of entries) {
        const bytes = entry.type === 'blob' ? repo.blobs.get(entry.hash) : undefined;
        if (entry.type === 'tree') {pendingTrees.push(entry.hash);}
        if (bytes) {blobs.set(entry.hash, bytes);}
      }
    }
  }
  repo.commits = repo.commits.filter((commit) => commits.has(commit.hash));
  repo.trees = trees;
  repo.blobs = blobs;
  repo.filesByRef = new Map([...repo.filesByRef].filter(([hash]) => commits.has(hash)));
}

/**
 * Keeps the newest `depth` commits of the default branch, like a shallow
 * import: the oldest kept commit still lists its parents, which are not
 * stored. Other branches, and tags outside what is kept, are dropped.
 */
function shallow(repo: MockRepoStore, depth: number): void {
  const byHash = new Map(repo.commits.map((commit) => [commit.hash, commit]));
  const kept = new Set<string>();
  for (let next = repo.branches.get(repo.head); next && kept.size < depth; next = byHash.get(next)?.parents[0]) {
    kept.add(next);
  }
  repo.commits = repo.commits.filter((commit) => kept.has(commit.hash));
  for (const hash of repo.filesByRef.keys()) {
    if (!kept.has(hash)) {
      repo.filesByRef.delete(hash);
    }
  }
  for (const [name] of repo.branches) {
    if (name !== repo.head) {
      repo.branches.delete(name);
    }
  }
  for (const [name, hash] of repo.tags) {
    if (!kept.has(hash)) {
      repo.tags.delete(name);
    }
  }
  keepReachable(repo);
}

/**
 * In-memory mock transport implementing the Cloudflare Artifacts REST routes.
 * Great for unit tests, Storybook, and running the examples without credentials.
 */
export function createMockArtifactsTransport(
  options: MockTransportOptions = {}
): ArtifactsTransport {
  assertKnownOptions('createMockArtifactsTransport', options, [
    'latencyMs',
    'repos',
    'includeDefaultData',
    'defaultNamespace',
    'importSources',
    'importDelayMs',
    'tokenResponseField',
    'limitError',
  ]);
  const limitError = options.limitError === undefined ? undefined : MOCK_LIMIT_ERRORS.get(options.limitError);
  if (options.limitError !== undefined && !limitError) {
    throw new TypeError(`createMockArtifactsTransport: unknown limitError \`${String(options.limitError)}\``);
  }
  const latencyMs = options.latencyMs ?? 40;
  const importDelayMs = options.importDelayMs ?? 0;
  const tokenResponseField = options.tokenResponseField ?? 'plaintext';
  const namespaces = new Map<string, ArtifactNamespace>();
  const reposByNs = new Map<string, Map<string, MockRepoStore>>();

  const nowIso = new Date().toISOString();
  if (options.includeDefaultData ?? true) {
    namespaces.set('acme-agents', {
      namespace: 'acme-agents',
      jurisdiction: 'unrestricted',
      repo_count: 2,
      created_at: nowIso,
      updated_at: nowIso,
    });
    namespaces.set('eu-sandboxes', {
      namespace: 'eu-sandboxes',
      jurisdiction: 'eu',
      repo_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const acmeRepos = new Map<string, MockRepoStore>();
    acmeRepos.set('agent-checkout-app', seedCheckoutApp());
    acmeRepos.set('edge-auth-worker', seedEdgeAuthWorker());
    reposByNs.set('acme-agents', acmeRepos);
    reposByNs.set('eu-sandboxes', new Map());
  }

  for (const [ns, repos] of Object.entries(options.repos ?? {})) {
    if (!namespaces.has(ns)) {
      namespaces.set(ns, {
        namespace: ns,
        jurisdiction: 'unrestricted',
        repo_count: 0,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    const nsRepos = reposByNs.get(ns) ?? new Map<string, MockRepoStore>();
    for (const [name, fixture] of Object.entries(repos)) {
      nsRepos.set(name, buildFixtureRepo(ns, name, fixture));
    }
    reposByNs.set(ns, nsRepos);
    const meta = namespaces.get(ns);
    if (meta) {
      namespaces.set(ns, { ...meta, repo_count: nsRepos.size });
    }
  }

  const defaultNamespace = options.defaultNamespace ?? reposByNs.keys().next().value;

  let tokenSeq = 10;

  function syncRepoCount(ns: string): void {
    const meta = namespaces.get(ns);
    if (meta) {
      namespaces.set(ns, { ...meta, repo_count: reposByNs.get(ns)?.size ?? 0 });
    }
  }

  function requireNamespace(ns: string): Map<string, MockRepoStore> {
    const map = reposByNs.get(ns);
    if (!map) {
      throw mockError(`Namespace "${ns}" not found`, 404, 10_200);
    }
    return map;
  }

  /** `namespace/repo` of imports still running. */
  const importing = new Set<string>();

  function requireRepo(ns: string, name: string): MockRepoStore {
    const repo = requireNamespace(ns).get(name);
    if (!repo) {
      throw mockError(`Repository "${ns}/${name}" not found`, 404, 10_200);
    }
    return repo;
  }

  /** What create, import and fork check first: the namespace, then a valid name (400 10101) that is free (409 10201, or 10302 while it is imported). */
  function requireFreeName(ns: string, name: string | undefined): string {
    const map = requireNamespace(ns);
    const valid = requireValidRepoName(name);
    if (map.has(valid)) {
      throw mockError(`Repository "${valid}" already exists`, 409, 10_201);
    }
    // A name being imported is taken: a create or fork must not be overwritten when the import lands.
    if (importing.has(`${ns}/${valid}`)) {
      throw createArtifactsError(`Repository "${valid}" is currently being imported`, 409, [{ code: 10_302, message: 'Retry after 5 seconds' }], 5);
    }
    return valid;
  }

  /** Stores `repo` and answers like create, import and fork do: with a one-time git `token`. */
  function addRepo(ns: string, repo: MockRepoStore, tokenPrefix: string): CreateRepoResult {
    const { meta } = repo;
    requireNamespace(ns).set(meta.name, repo);
    syncRepoCount(ns);
    return {
      id: meta.id,
      name: meta.name,
      description: meta.description,
      default_branch: meta.default_branch,
      remote: meta.remote,
      token: `${tokenPrefix}${fakeSha(meta.id).slice(0, 16)}`,
    };
  }

  const transport: ArtifactsTransport = {
    direct: true,
    async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
      if (latencyMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, latencyMs);
        });
      }
      if (req.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      // Like the real transports.
      const parsed = parseArtifactsRequest(req);
      if (!('resource' in parsed)) {
        throw parsed;
      }
      if (limitError) {
        throw createArtifactsError(limitError.message, limitError.status, [{ code: limitError.code, message: limitError.message }]);
      }
      const { resource } = parsed;
      const rawNs = resource === 'namespaces' ? '' : parsed.namespace;
      const ns = rawNs === DEFAULT_NAMESPACE ? (defaultNamespace ?? rawNs) : rawNs;
      const repoName = 'repo' in parsed && parsed.repo !== undefined ? parsed.repo : '';

      if (repoName && importing.has(`${ns}/${repoName}`)) {
        throw createArtifactsError(`Repository "${repoName}" is currently being imported`, 409, [{ code: 10_302, message: 'Retry after 5 seconds' }], 5);
      }

      // /namespaces
      if (resource === 'namespaces') {
        if (req.method === 'GET') {
          return { data: Array.from(namespaces.values()) as T };
        }
        if (req.method === 'POST') {
          const body = req.body as CreateNamespaceParams;
          if (typeof body.namespace !== 'string' || !NAMESPACE_NAME_RE.test(body.namespace)) {
            throw mockError(`Invalid namespace name "${body.namespace}"`, 400, 10_101);
          }
          if (namespaces.has(body.namespace)) {
            throw mockError(`Namespace "${body.namespace}" already exists`, 409, 10_201);
          }
          const created: ArtifactNamespace = {
            namespace: body.namespace,
            jurisdiction: body.jurisdiction ?? 'unrestricted',
            repo_count: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          namespaces.set(body.namespace, created);
          reposByNs.set(body.namespace, new Map());
          return { data: created as T };
        }
      }

      // /namespaces/:ns
      if (resource === 'namespace') {
        if (req.method === 'GET') {
          const meta = namespaces.get(ns);
          if (!meta) {throw mockError(`Namespace "${ns}" not found`, 404, 10_200);}
          return { data: meta as T };
        }
        if (req.method === 'DELETE') {
          const map = requireNamespace(ns);
          if (map.size > 0) {
            throw mockError('Namespace is not empty', 409, 10_202);
          }
          namespaces.delete(ns);
          reposByNs.delete(ns);
          return { data: {} as T };
        }
      }

      // /namespaces/:ns/tokens
      if (resource === 'tokens' && !repoName) {
        if (req.method === 'POST') {
          const body = req.body as CreateTokenWire;
          const repo = requireRepo(ns, body.repo);
          const ttlSec = body.ttl ?? 86_400;
          if (!Number.isInteger(ttlSec) || ttlSec < 60 || ttlSec > 31_536_000) {
            const message = 'ttl must be between 60 and 31536000 seconds';
            throw mockError(message, 400, 10_103);
          }
          const scope = body.scope ?? 'write';
          const id = `tok${String(++tokenSeq).padStart(13, '0')}`;
          const expiresMs = Date.now() + ttlSec * 1000;
          const expiresAt = new Date(expiresMs).toISOString();
          const token: ArtifactToken = {
            id,
            scope,
            state: 'active',
            created_at: new Date().toISOString(),
            expires_at: expiresAt,
          };
          repo.tokens.unshift(token);
          const secret = `art_v2_mock_${fakeSha(id)}?expires=${Math.floor(expiresMs / 1000)}`;
          const secretFields: CreatedTokenSecret =
            tokenResponseField === 'token'
              ? { token: secret }
              : tokenResponseField === 'both'
                ? { token: secret, plaintext: secret }
                : { plaintext: secret };
          const result: CreateTokenResultWire = {
            id,
            ...secretFields,
            scope,
            expires_at: expiresAt,
          };
          return { data: result as T };
        }
      }

      // /namespaces/:ns/tokens/:id
      if (parsed.resource === 'tokens' && parsed.tokenId !== undefined) {
        const { tokenId } = parsed;
        // Like the SDK's binding and REST transports: only a token of `?repo=`.
        const revokeRepo = req.query?.repo;
        if (typeof revokeRepo !== 'string' || revokeRepo === '') {
          throw invalidInput('Revoking a token needs the repo name (?repo=)');
        }
        const repo = requireRepo(ns, revokeRepo);
        const index = repo.tokens.findIndex((t) => t.id === tokenId);
        const tok = index === -1 ? undefined : repo.tokens[index];
        if (tok) {
          repo.tokens[index] = { ...tok, state: 'revoked' };
          return { data: { id: tokenId } as T };
        }
        throw mockError(`Token "${tokenId}" not found`, 404, 10_200);
      }

      // /namespaces/:ns/repos
      if (resource === 'repos') {
        const map = requireNamespace(ns);

        if (req.method === 'GET') {
          let items = Array.from(map.values()).map((r): ArtifactRepo => ({ ...r.meta, status: 'ready' }));
          const search = normalizeSearchTerm(typeof req.query?.search === 'string' ? req.query.search : undefined);
          if (search) {
            items = items.filter((r) => matchesRepoSearch(r, search));
          }
          const sort = String(req.query?.sort ?? 'created_at');
          const dir = (req.query?.direction ?? (sort === 'name' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
          items.sort((a, b) => {
            const av = sort === 'name' ? a.name : (a[sort as keyof ArtifactRepo] ?? '');
            const bv = sort === 'name' ? b.name : (b[sort as keyof ArtifactRepo] ?? '');
            return String(av).localeCompare(String(bv)) * dir;
          });
          const limit = req.query?.limit === undefined ? undefined : Number(req.query.limit);
          if (limit === undefined) {
            return { data: items as T, resultInfo: { count: items.length, total_count: items.length, has_more: false } };
          }
          const start = req.query?.cursor ? Number(req.query.cursor) || 0 : 0;
          const page = items.slice(start, start + limit);
          const hasMore = start + limit < items.length;
          const cursor = hasMore ? String(start + limit) : undefined;
          return { data: page as T, resultInfo: { cursor, count: page.length, total_count: items.length, has_more: hasMore } };
        }

        if (req.method === 'POST') {
          const body = req.body as CreateRepoWire;
          const name = requireFreeName(ns, body.name);
          const meta = newMeta(ns, name, `${ns}/${name}`, {
            description: body.description ?? null,
            default_branch: body.default_branch ?? 'main',
            read_only: body.read_only ?? false,
          });
          const empty: MockRepoStore = {
            meta,
            commits: [],
            trees: new Map(),
            blobs: new Map(),
            filesByRef: new Map(),
            branches: new Map(),
            tags: new Map(),
            head: meta.default_branch,
            tokens: [],
          };
          return { data: addRepo(ns, empty, 'art_v1_bootstrap_') as T };
        }
      }

      // /namespaces/:ns/repos/:repo
      if (resource === 'repo') {
        if (req.method === 'GET') {
          return { data: requireRepo(ns, repoName).meta as T };
        }
        if (req.method === 'DELETE') {
          const repo = requireRepo(ns, repoName);
          requireNamespace(ns).delete(repoName);
          syncRepoCount(ns);
          return { data: { id: repo.meta.id } as T };
        }
      }

      // /namespaces/:ns/repos/:repo/:action...
      if (repoName) {

        if (resource === 'import') {
          requireFreeName(ns, repoName);
          const body = req.body as ImportRepoWire;
          if (!body.url?.startsWith('https://')) {
            throw invalidInput('Must be an HTTPS URL');
          }
          // Real imports block until done; `importDelayMs` lets UIs show that wait.
          if (importDelayMs > 0) {
            const key = `${ns}/${repoName}`;
            importing.add(key);
            try {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, importDelayMs);
              });
            } finally {
              importing.delete(key);
            }
          }
          const source = options.importSources?.[body.url.replace(/\.git$/, '')];
          // Like production, an import stores `default_branch: "main"` whatever the remote's HEAD is.
          const seeded = source
            ? buildFixtureRepo(ns, repoName, { ...source, branch: source.branch ?? 'main', defaultBranch: 'main' })
            : seedEdgeAuthWorker();
          if (body.depth !== undefined) {
            shallow(seeded, body.depth);
          }
          seeded.meta = newMeta(ns, repoName, `import:${ns}/${repoName}`, {
            ...seeded.meta,
            description: null,
            source: `git:${body.url.endsWith('.git') ? body.url : `${body.url}.git`}`,
            read_only: body.read_only ?? false,
          });
          return { data: addRepo(ns, seeded, 'art_v1_import_') as T };
        }

        // The proxy-only template route. A client on the mock reaches it only
        // without `engine.allowTemplateUrl`, and a binding would answer 404:
        // say what to set instead. Behind `createArtifactsHandler({ transport:
        // mock, allowTemplateUrl })` the handler imports, and this is not used.
        if (resource === 'from-template') {
          throw invalidInput(TEMPLATE_NEEDS_ALLOW_LIST);
        }

        const repo = requireRepo(ns, repoName);

        if (resource === 'fork') {
          const body = req.body as ForkRepoWire;
          const name = requireFreeName(ns, body.name);
          const forked: MockRepoStore = {
            meta: newMeta(ns, name, `fork:${ns}/${name}`, {
              ...repo.meta,
              description: body.description ?? null,
              source: `artifacts:${ns}/${repoName}`,
              read_only: body.read_only ?? false,
            }),
            commits: [...repo.commits],
            trees: new Map(repo.trees),
            blobs: new Map(repo.blobs),
            filesByRef: new Map(repo.filesByRef),
            // Artifacts currently ignores `default_branch_only` and copies every branch and tag.
            branches: new Map(repo.branches),
            tags: new Map(repo.tags),
            head: repo.head,
            tokens: [],
          };
          const result: ForkRepoResult = {
            ...addRepo(ns, forked, 'art_v1_fork_'),
            objects: repo.blobs.size + repo.trees.size + repo.commits.length,
          };
          return { data: result as T };
        }

        if (resource === 'log') {
          const offset = Number(req.query?.offset ?? 0);
          const limit = Math.min(Number(req.query?.limit ?? 50), 1000);
          if (!(limit > 0)) {throw invalidInput('Too small: expected number to be >0');}
          if (!(offset >= 0)) {throw invalidInput('Too small: expected number to be >=0');}
          // No ref means git HEAD (refs/heads/<head>), never a same-named tag or `default_branch`.
          const byHash = new Map(repo.commits.map((c) => [c.hash, c]));
          // Newest first along first parents, like `git log --first-parent`.
          const chain: Array<ArtifactCommitWire> = [];
          let next = req.query?.ref === undefined ? repo.branches.get(repo.head) : resolveRef(repo, String(req.query.ref));
          while (next && chain.length < offset + limit) {
            const commit = byHash.get(next);
            if (!commit) {break;}
            chain.push(commit);
            next = commit.parents[0];
          }
          return { data: chain.slice(offset) as T };
        }

        // The SDK's own route (see `SDK_REFS_ACTION`), not an Artifacts REST route.
        if (resource === 'refs') {
          const refs: ArtifactRefs = {
            defaultBranch: repo.branches.has(repo.head) ? repo.head : null,
            branches: sortedRefs(repo.branches),
            tags: sortedRefs(repo.tags),
          };
          return { data: refs as T };
        }

        // The SDK's paths route, answered as a proxy answers it.
        if (resource === 'paths') {
          const asked = readFilePathsQuery(req.query);
          if (!('target' in asked)) {
            throw asked;
          }
          return { data: mockFilePaths(repo, asked.target, asked.limits) as T };
        }

        if (parsed.resource === 'commit') {
          const hash = requireSha(parsed.hash);
          const commit = repo.commits.find((c) => c.hash === hash);
          if (!commit) {
            throw mockError(`Commit "${hash}" not found`, 404, 10_200);
          }
          return { data: commit as T };
        }

        if (parsed.resource === 'tree') {
          const hash = requireSha(parsed.hash);
          const entries = repo.trees.get(hash);
          if (!entries) {
            // Production REST accepts a commit hash, but the local simulator rejects it (INTERNAL_ERROR);
            // the mock refuses commit and blob hashes with the documented wrong-object-type 422 (10100)
            // so callers pass commit.treeHash instead of breaking on the simulator.
            if (repo.commits.some((c) => c.hash === hash) || repo.blobs.has(hash)) {
              throw mockError(`Hash "${hash}" is not a tree (pass commit.treeHash for a commit's root folder)`, 422, 10_100);
            }
            throw mockError(`Tree "${hash}" not found`, 404, 10_200);
          }
          return { data: entries as T };
        }

        if (parsed.resource === 'blob') {
          const bytes = repo.blobs.get(requireSha(parsed.hash));
          if (!bytes) {
            throw mockError(`Blob "${parsed.hash}" not found`, 404, 10_200);
          }
          return { data: new Uint8Array(bytes) as T };
        }

        if (resource === 'file') {
          if (!req.query?.ref) {throw invalidInput('ref query parameter required');}
          if (!req.query.path) {throw invalidInput('path query parameter required');}
          const ref = String(req.query.ref);
          const filePath = String(req.query.path).replace(/^\.?\//, '');
          const commitHash = resolveRef(repo, ref);
          const blobHash = commitHash ? repo.filesByRef.get(commitHash)?.get(filePath) : undefined;
          const bytes = blobHash ? repo.blobs.get(blobHash) : undefined;
          if (!bytes) {
            throw mockError(`File "${filePath}" not found at ref "${ref}"`, 404, 10_200);
          }
          if (req.responseType === 'bytes' || req.responseType === 'stream') {
            return { data: new Uint8Array(bytes) as T, contentType: 'application/octet-stream' };
          }
          return { data: new TextDecoder('utf-8').decode(bytes) as T, contentType: 'application/octet-stream' };
        }

        if (parsed.resource === 'raw') {
          const commitHash = resolveRef(repo, parsed.ref);
          const { filePath } = parsed;
          const blobHash = commitHash ? repo.filesByRef.get(commitHash)?.get(filePath) : undefined;
          const bytes = blobHash ? repo.blobs.get(blobHash) : undefined;
          if (!bytes) {
            throw mockError(`Raw file "${filePath}" not found`, 404, 10_200);
          }
          return { data: new Uint8Array(bytes) as T, contentType: sniffContentType(bytes) };
        }

        if (resource === 'tokens') {
          const state = String(req.query?.state ?? 'active');
          const filtered =
            state === 'all' ? repo.tokens : repo.tokens.filter((t) => t.state === state);
          return pageOfTokens(filtered, req) as TransportResponse<T>;
        }
      }

      // Real unknown routes answer a plain-text 404 with no error code.
      throw mockError(`Mock route not implemented: ${req.method} ${req.path}`, 404, 0);
    },
  };
  return transport;
}
