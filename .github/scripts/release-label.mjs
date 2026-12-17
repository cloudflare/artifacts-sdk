import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PKG = '@cloudflare/artifacts';
const SDK_PKG_PATH = 'packages/sdk/package.json';
const RANK = { patch: 1, minor: 2, major: 3 };
const DEV_ONLY_PKG_KEYS = new Set(['devDependencies', 'scripts', 'packageManager']);
const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'];
const LABELS = {
  'release: major': { color: 'b60205', description: 'Breaking release (major changeset)' },
  'release: minor': { color: '0e8a16', description: 'Feature release (minor changeset)' },
  'release: patch': { color: '1d76db', description: 'Patch release (patch changeset)' },
  'release: next': { color: 'fbca04', description: 'Ships in the next release; no changeset needed' },
  'release: none': { color: 'cfd3d7', description: 'Does not touch files shipped in @cloudflare/artifacts' },
};
const SHIPPED_EXACT = new Set([
  SDK_PKG_PATH,
  'packages/sdk/README.md',
  'packages/sdk/LICENSE',
  'packages/sdk/NOTICE',
  'packages/sdk/THIRD_PARTY_NOTICES.md',
  'packages/sdk/tsdown.config.ts',
  'packages/sdk/tsconfig.json',
  'packages/sdk/tsconfig.build.json',
  'packages/sdk/scripts/copy-docs.mjs',
  'tsconfig.base.json',
  'llms.txt',
]);

export function isShippedPath(path) {
  if (SHIPPED_EXACT.has(path) || path.startsWith('docs/')) {
    return true;
  }
  if (path.startsWith('packages/sdk/src/')) {
    return !/\.test\.tsx?$/.test(path);
  }
  return false;
}

export function parseChangesetBump(content) {
  let inFrontmatter = false;
  let bump = null;
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === '---') {
      if (inFrontmatter) {
        break;
      }
      inFrontmatter = true;
      continue;
    }
    if (!inFrontmatter) {
      continue;
    }
    const match = line.match(/^['"]?([^'":]+?)['"]?\s*:\s*(major|minor|patch)\s*$/);
    if (match && match[1] === PKG && (!bump || RANK[match[2]] > RANK[bump])) {
      bump = match[2];
    }
  }
  return bump;
}

export function parseCatalog(yaml) {
  const catalog = {};
  let inCatalog = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (!inCatalog) {
      if (/^catalog:\s*(?:#.*)?$/.test(line)) {
        inCatalog = true;
      }
      continue;
    }
    if (/^\s*(?:#.*)?$/.test(line)) {
      continue;
    }
    if (!/^\s/.test(line)) {
      break;
    }
    const match = line.match(/^\s+(?:'([^']+)'|"([^"]+)"|([^'"\s:][^:]*?))\s*:\s*(.+?)\s*$/);
    if (match) {
      const name = match[1] ?? match[2] ?? match[3].trim();
      const raw = match[4].replace(/\s+#.*$/, '').trim();
      catalog[name] = raw.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return catalog;
}

export function resolveCatalogDeps(pkg, catalog) {
  if (!pkg || typeof pkg !== 'object') {
    return pkg;
  }
  const out = { ...pkg };
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
      continue;
    }
    const resolved = {};
    for (const [name, range] of Object.entries(deps)) {
      if (range === 'catalog:' || range === 'catalog:default') {
        resolved[name] = catalog && Object.hasOwn(catalog, name) ? catalog[name] : Symbol(`unresolved:${name}`);
      } else {
        resolved[name] = range;
      }
    }
    out[field] = resolved;
  }
  return out;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length && keysA.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

export function isPackageJsonDevOnly(basePkg, headPkg) {
  if (!basePkg || !headPkg || typeof basePkg !== 'object' || typeof headPkg !== 'object') {
    return false;
  }
  const keys = new Set([...Object.keys(basePkg), ...Object.keys(headPkg)]);
  for (const key of keys) {
    if (DEV_ONLY_PKG_KEYS.has(key)) {
      continue;
    }
    if (!Object.hasOwn(basePkg, key) || !Object.hasOwn(headPkg, key) || !deepEqual(basePkg[key], headPkg[key])) {
      return false;
    }
  }
  return true;
}

export function decideRelease({ headRef, files, changesetBumps, currentLabels, pkgDiff }) {
  if (headRef.startsWith('changeset-release/')) {
    return { label: 'release: none', ok: true, reason: 'release PR' };
  }
  const highest = changesetBumps.reduce((best, b) => (b && (!best || RANK[b] > RANK[best]) ? b : best), null);
  if (highest) {
    return { label: `release: ${highest}`, ok: true, reason: `${highest} changeset` };
  }
  const shipped = files.filter(isShippedPath);
  if (shipped.length === 0) {
    return { label: 'release: none', ok: true, reason: 'no shipped paths changed' };
  }
  if (shipped.length === 1 && shipped[0] === SDK_PKG_PATH && pkgDiff && isPackageJsonDevOnly(pkgDiff.basePkg, pkgDiff.headPkg)) {
    return { label: 'release: none', ok: true, reason: 'package.json dev-only change' };
  }
  if (currentLabels.includes('release: next')) {
    return { label: 'release: next', ok: true, reason: 'waived via release: next' };
  }
  return {
    label: null,
    ok: false,
    reason: `shipped paths changed (${shipped.slice(0, 3).join(', ')}${shipped.length > 3 ? ', ...' : ''})`,
  };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' });
}

function fetchRaw(repo, path, ref) {
  return gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${encodeURI(path)}?ref=${ref}`]);
}

function fetchResolvedPkg(repo, ref) {
  const pkg = JSON.parse(fetchRaw(repo, SDK_PKG_PATH, ref));
  const usesCatalog = DEP_FIELDS.some((f) => Object.values(pkg[f] ?? {}).some((v) => v === 'catalog:' || v === 'catalog:default'));
  if (!usesCatalog) {
    return pkg;
  }
  try {
    return resolveCatalogDeps(pkg, parseCatalog(fetchRaw(repo, 'pnpm-workspace.yaml', ref)));
  } catch {
    return resolveCatalogDeps(pkg, null);
  }
}

function run() {
  const { REPO, PR, DRY_RUN } = process.env;
  const dryRun = DRY_RUN === '1' || DRY_RUN === 'true';
  let { PR_BASE_SHA: prBaseSha, HEAD_REF: headRef, HEAD_REPO: headRepo, HEAD_SHA: headSha } = process.env;
  let currentLabels = process.env.LABELS ? JSON.parse(process.env.LABELS) : null;
  if (!prBaseSha || !headRef || !headRepo || !headSha || !currentLabels) {
    const pr = JSON.parse(gh(['api', `repos/${REPO}/pulls/${PR}`]));
    prBaseSha ??= pr.base.sha;
    headRef ??= pr.head.ref;
    headRepo ??= pr.head.repo?.full_name ?? REPO;
    headSha ??= pr.head.sha;
    currentLabels ??= pr.labels.map((l) => l.name);
  }
  const rawFiles = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${REPO}/pulls/${PR}/files`])).flat();
  const changedPaths = rawFiles.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  const changesetBumps = rawFiles
    .filter((f) => f.status !== 'removed' && /^\.changeset\/[^/]+\.md$/.test(f.filename) && f.filename !== '.changeset/README.md')
    .map((f) => parseChangesetBump(fetchRaw(headRepo, f.filename, headSha)));
  const shipped = changedPaths.filter(isShippedPath);
  const pkgEntry = rawFiles.find((f) => f.filename === SDK_PKG_PATH);
  let pkgDiff = null;
  if (shipped.length === 1 && shipped[0] === SDK_PKG_PATH && pkgEntry?.status === 'modified') {
    const headOwner = headRepo.split('/')[0];
    const mergeBaseSha = JSON.parse(gh(['api', `repos/${REPO}/compare/${prBaseSha}...${headOwner}:${headSha}`])).merge_base_commit.sha;
    pkgDiff = { basePkg: fetchResolvedPkg(REPO, mergeBaseSha), headPkg: fetchResolvedPkg(headRepo, headSha) };
  }
  const decision = decideRelease({ headRef, files: changedPaths, changesetBumps, currentLabels, pkgDiff });
  const toRemove = currentLabels.filter((l) => l.startsWith('release:') && l !== decision.label);
  const toAdd = decision.label && !currentLabels.includes(decision.label) ? decision.label : null;
  process.stdout.write(`PR #${PR}: ${decision.ok ? 'PASS' : 'FAIL'} | label=${decision.label ?? '(none)'} | ${decision.reason}\n`);
  if (!dryRun) {
    for (const label of toRemove) {
      try {
        gh(['api', '-X', 'DELETE', `repos/${REPO}/issues/${PR}/labels/${encodeURIComponent(label)}`]);
      } catch {
        // Ignore 404 if another run already removed the label.
      }
    }
    if (toAdd) {
      const meta = LABELS[toAdd];
      gh(['label', 'create', toAdd, '--repo', REPO, '--color', meta.color, '--description', meta.description, '--force']);
      gh(['api', '-X', 'POST', `repos/${REPO}/issues/${PR}/labels`, '-f', `labels[]=${toAdd}`]);
    }
  }
  if (!decision.ok) {
    process.stderr.write(
      `::error::This PR changes files shipped in ${PKG} without a changeset (${decision.reason}). Run \`pnpm changeset\` and commit the file, or have a maintainer add the \`release: next\` label if it should ship in the next release without a changelog entry.\n`,
    );
    if (!dryRun) {
      process.exit(1);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
