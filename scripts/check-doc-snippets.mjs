// Type-checks every ts/tsx fence in the Markdown docs under strict tsc, one module per
// doc: a guide's snippets in order, imports merged, so a step may use what an earlier
// step of the same guide declares. Errors are reported per snippet; exits 1 on any.
// Redeclaring a name (a "swap this for that" snippet) is allowed. `/* … */` inside an
// object literal stands for the reader's other options. A snippet that does not parse
// on its own is reported and left out of its doc's module. `export default` becomes a
// const, since a guide may show more than one file (a config and a Worker).
//
// The snippets compile in scenarios/node_modules/.doc-snippets, so they resolve
// @cloudflare/artifacts, effect, react and @pierre/diffs from the scenarios package.
// Needs the SDK built (`pnpm build:sdk`).
//
// Usage: node scripts/check-doc-snippets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const scratch = path.join(root, 'scenarios/node_modules/.doc-snippets');

// Its binding shape is shorthand (parameters without types), not code to copy.
const skip = new Set(['docs/artifacts-api.md']);
const docs = [
  'README.md',
  'packages/sdk/README.md',
  ...fs
    .readdirSync(path.join(root, 'docs'), { recursive: true })
    .filter((f) => f.endsWith('.md') && !skip.has(path.join('docs', f)))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join('docs', f)),
  'examples/artifacts-explorer/README.md',
  'scenarios/README.md',
];

// Names the docs leave to the reader's app.
const prelude = `import type { ArtifactsWorkerBinding, AuthorizeRules, ParsedArtifactsRoute } from '@cloudflare/artifacts/server';
declare global {
  interface Env {
    ARTIFACTS: ArtifactsWorkerBinding;
    CF_ACCOUNT_ID: string;
    CF_ARTIFACTS_TOKEN: string;
    TOKENS: KVNamespaceLike;
  }
  interface KVNamespaceLike {
    put(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
    list(opts: { prefix: string; cursor?: string }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>;
  }
  interface KVNamespace extends KVNamespaceLike {}
  const env: Env;
  interface AppUser {
    id: string;
    namespaces: Array<string>;
    canWrite(namespace: string, repo: string): boolean;
    canOpen(namespace: string, repo: string): boolean;
    canCreate(namespace: string, repo: string): boolean;
  }
  function sessionUser(request: Request): Promise<AppUser | null>;
  function canAccess(request: Request, route: ParsedArtifactsRoute): boolean | Promise<boolean>;
  function getSessionToken(): Promise<string>;
  const authorize: AuthorizeRules;
  declare module './components/kumo/artifacts/artifacts' {
    import type { ArtifactsLoaders } from '@cloudflare/artifacts';
    import type { JSX } from 'react';
    export function Artifacts(props: ArtifactsLoaders & { namespace?: string }): JSX.Element;
  }
}
export {};
`;

const tsconfig = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    jsx: 'react-jsx',
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ['ES2022', 'DOM', 'DOM.Iterable'],
    isolatedModules: true,
    noUnusedLocals: false,
    types: [],
  },
  include: ['prelude.d.ts', 'snips/*'],
};

fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
fs.writeFileSync(path.join(scratch, 'prelude.d.ts'), prelude);
fs.writeFileSync(path.join(scratch, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));

const all = [];
for (const doc of docs) {
  const text = fs.readFileSync(path.join(root, doc), 'utf8');
  const re = /^([ \t]*)```(ts|tsx)\s*\n([\s\S]*?)^\1```/gm;
  let m;
  while ((m = re.exec(text))) {
    const indent = m[1];
    let body = m[3]
      .split('\n')
      .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l))
      .join('\n');
    const imports = [];
    body = body.replaceAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+'([^']+)';?\n?/g, (_, t, names, mod) => {
      for (const n of names.split(',').map((x) => x.trim()).filter(Boolean)) {
        imports.push([mod, t ? `type ${n}` : n]);
      }
      return '';
    });
    all.push({
      doc,
      key: `${doc}:${text.slice(0, m.index).split('\n').length}`,
      tsx: m[2] === 'tsx',
      imports,
      body: body.replaceAll('/* … */', '...({} as any),').replaceAll(/^export default /gm, () => `const __default${all.length} = `),
    });
  }
}

function compile(files) {
  const out = path.join(scratch, 'snips');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out);
  const ranges = [];
  for (const [name, snips] of files) {
    const imp = new Map();
    for (const s of snips) {
      for (const [mod, n] of s.imports) {
        imp.set(mod, (imp.get(mod) ?? new Set()).add(n));
      }
    }
    let src =
      [...imp]
        .map(([mod, set]) => {
          const plain = new Set([...set].filter((x) => !x.startsWith('type ')));
          const names = [...set].filter((x) => !(x.startsWith('type ') && plain.has(x.slice(5))));
          return `import { ${names.join(', ')} } from '${mod}';`;
        })
        .join('\n') + '\n';
    for (const s of snips) {
      const start = src.split('\n').length;
      src += `{}\n${s.body}\n`;
      ranges.push({ name, start, key: s.key });
    }
    fs.writeFileSync(path.join(out, name), src + 'export {};\n');
  }
  let res = '';
  try {
    execFileSync(path.join(root, 'node_modules/.bin/tsc'), ['-p', scratch], { encoding: 'utf8', cwd: scratch });
  } catch (error) {
    res = error.stdout;
  }
  const fails = new Map();
  for (const l of res.split('\n')) {
    const m = /snips\/([^(]+)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(l);
    // Redeclared names are allowed; see the header.
    if (!m || m[3] === 'TS2451' || m[3] === 'TS2300') {
      continue;
    }
    const ln = +m[2];
    const r = ranges.filter((x) => x.name === m[1] && ln >= x.start).at(-1);
    if (r) {
      fails.set(r.key, [...(fails.get(r.key) ?? []), `  ${m[3]} (+${ln - r.start}) ${m[4]}`]);
    }
  }
  return fails;
}

// Pass 1: each snippet alone, to find the ones that do not parse.
const broken = new Map();
for (const [k, v] of compile(all.map((s, i) => [`alone${i}.${s.tsx ? 'tsx' : 'ts'}`, [s]]))) {
  const syntax = v.filter((e) => / TS1\d{3} /.test(e));
  if (syntax.length) {
    broken.set(k, syntax);
  }
}
// Pass 2: one module per doc.
const byDoc = new Map();
for (const s of all) {
  if (!broken.has(s.key)) {
    byDoc.set(s.doc, [...(byDoc.get(s.doc) ?? []), s]);
  }
}
const fails = compile(
  [...byDoc].map(([doc, snips]) => [`${doc.replaceAll(/[/.]/g, '_')}.${snips.some((s) => s.tsx) ? 'tsx' : 'ts'}`, snips]),
);
for (const [k, v] of [...broken, ...fails]) {
  process.stdout.write(`${k}\n${v.join('\n')}\n`);
}
process.stdout.write(`\n${all.length - broken.size - fails.size}/${all.length} doc snippets compile\n`);
process.exitCode = broken.size + fails.size ? 1 : 0;
