import type { MockRepoFixture } from '@cloudflare/artifacts/mock';

/**
 * Realistic repos for the scenarios: renames, deletions, binaries, unicode paths,
 * deep nesting, large files, wide diffs, long histories, empty and read-only repos.
 */

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const bigFile = (lines: number, tag: string) =>
  Array.from({ length: lines }, (_, i) => `export const ${tag}_${i} = ${i}; // line ${i + 1}`).join('\n') + '\n';

const deepPath = 'src/features/checkout/steps/payment/providers/stripe/webhooks/handler.ts';

const storefrontV1: Record<string, string | Uint8Array> = {
  'README.md': '# Storefront\n\nTenant A storefront.\n',
  'package.json': '{\n  "name": "storefront",\n  "version": "1.0.0"\n}\n',
  'src/cart.ts': 'export function total(items: number[]) {\n  return items.reduce((a, b) => a + b, 0);\n}\n',
  'src/legacy/discounts.ts': 'export const DISCOUNT = 0.1;\n',
  'docs/über guide.md': '# Über guide\n\nUnicode and spaces in paths.\n',
  'assets/logo.png': PNG_BYTES,
};

const storefrontV2: Record<string, string | Uint8Array> = {
  ...storefrontV1,
  'src/cart.ts':
    'export function total(items: number[], discount = 0) {\n  const sum = items.reduce((a, b) => a + b, 0);\n  return sum * (1 - discount);\n}\n',
  'src/generated/catalog.ts': bigFile(1500, 'SKU'),
  [deepPath]: 'export async function handle(event: unknown) {\n  return event;\n}\n',
};

const { 'src/legacy/discounts.ts': legacyDiscounts = '', ...storefrontV3Base } = storefrontV2;
const storefrontV3: Record<string, string | Uint8Array> = {
  ...storefrontV3Base,
  // Same contents at a new path: an exact rename.
  'src/pricing/discounts.ts': legacyDiscounts,
  'src/cart.ts':
    'import { DISCOUNT } from "./pricing/discounts";\n\nexport function total(items: number[], discount = DISCOUNT) {\n  const sum = items.reduce((a, b) => a + b, 0);\n  return Math.round(sum * (1 - discount) * 100) / 100;\n}\n',
  'assets/logo.png': new Uint8Array([...PNG_BYTES, 0x01]),
};

function monorepoFiles(version: 1 | 2): Record<string, string> {
  const files: Record<string, string> = {};
  for (let pkg = 0; pkg < 20; pkg++) {
    for (let mod = 0; mod < 20; mod++) {
      const index = pkg * 20 + mod;
      const path = `packages/pkg-${pkg}/src/module-${mod}.ts`;
      const body = `export const value${index} = ${index};\n`;
      if (version === 1) {
        files[path] = body;
        continue;
      }
      if (index < 80) {
        files[path] = `${body}export const changed${index} = true;\n`;
      } else if (index < 90) {
        // deleted at head
      } else if (index < 100) {
        files[path.replace('module-', 'renamed-')] = body;
      } else {
        files[path] = body;
      }
    }
  }
  if (version === 2) {
    for (let i = 0; i < 20; i++) {
      files[`packages/new-${i}/index.ts`] = `export const fresh${i} = ${i};\n`;
    }
  }
  return files;
}

const author = (name: string) => ({ name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });

export const SCENARIO_REPOS: Record<string, Record<string, MockRepoFixture>> = {
  'tenant-a': {
    storefront: {
      description: 'Tenant A storefront',
      commits: [
        { message: 'Initial storefront', author: author('Maya Chen'), files: storefrontV1 },
        {
          message: 'Add discount support, catalog, and webhook handler',
          author: author('Demo Agent'),
          files: storefrontV2,
        },
        {
          message: 'Move discounts to pricing module and refresh logo',
          author: author('Demo Agent'),
          files: storefrontV3,
        },
      ],
      tags: { 'v1.0.0': 0 },
    },
    monorepo: {
      description: '400-file monorepo with a 120-file change on a branch',
      commits: [
        { message: 'Seed monorepo', files: monorepoFiles(1) },
        // Lands on main after `refactor` forked: a tip-to-tip compare would show it as deleted.
        { message: 'Add roadmap', files: { ...monorepoFiles(1), 'docs/ROADMAP.md': '# Roadmap\n' } },
      ],
      branches: {
        refactor: { from: 0, commits: [{ message: 'Large refactor across packages', files: monorepoFiles(2) }] },
      },
    },
    'long-history': {
      description: '250 commits',
      commits: Array.from({ length: 250 }, (_, i) => ({
        message: `Commit ${i + 1}`,
        files: { 'CHANGELOG.md': `${Array.from({ length: i + 1 }, (__, j) => `- change ${j + 1}`).join('\n')}\n` },
      })),
    },
    empty: { description: 'No commits yet', commits: [] },
  },
  'tenant-b': {
    // Same repo name as tenant A with different content, to catch cache bleed between tenants.
    storefront: {
      description: 'Tenant B storefront (read-only mirror)',
      readOnly: true,
      commits: [
        { message: 'Tenant B initial import', files: { 'README.md': '# Tenant B storefront\n' } },
      ],
    },
  },
};

export const STOREFRONT_DEEP_PATH = deepPath;
