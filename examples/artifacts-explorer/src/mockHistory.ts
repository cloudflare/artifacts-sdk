import type { MockRepoFixture } from '@cloudflare/artifacts/mock';

/**
 * One more demo repo whose history mixes people and agents, so the commit
 * list shows both side by side. Authors are example.com addresses that
 * `people.ts` turns into names, photos and agent icons.
 */
const HOUR = 3600;

const steps: Array<{ message: string; email: string; name: string; hoursAgo: number; files: Record<string, string> }> = [
  {
    message: 'Scaffold the storefront Worker',
    email: 'maya@example.com',
    name: 'Maya Chen',
    hoursAgo: 72,
    files: {
      'README.md': '# Storefront agent\n\nA Worker that answers product questions and drafts orders.\n',
      'src/index.ts': "export default {\n  fetch() {\n    return new Response('ok');\n  },\n};\n",
    },
  },
  {
    message: 'Add a product catalog lookup tool',
    email: 'agents-sdk-bot@example.com',
    name: 'Agents SDK bot',
    hoursAgo: 50,
    files: {
      'src/tools/catalog.ts':
        "export interface Product {\n  sku: string;\n  name: string;\n  priceCents: number;\n}\n\nexport function findProduct(catalog: Product[], sku: string): Product | undefined {\n  return catalog.find((p) => p.sku === sku);\n}\n",
    },
  },
  {
    message: 'Review: name the tool after what it returns',
    email: 'devon@example.com',
    name: 'Devon Park',
    hoursAgo: 46,
    files: {
      'src/tools/catalog.ts':
        "export interface Product {\n  sku: string;\n  name: string;\n  priceCents: number;\n}\n\nexport function productBySku(catalog: Product[], sku: string): Product | undefined {\n  return catalog.find((p) => p.sku === sku);\n}\n",
    },
  },
  {
    message: 'Draft orders from chat messages',
    email: 'agent@example.com',
    name: 'Workers AI agent',
    hoursAgo: 30,
    files: {
      'src/orders.ts':
        "import type { Product } from './tools/catalog';\n\nexport interface DraftOrder {\n  items: Array<{ product: Product; quantity: number }>;\n}\n\nexport function totalCents(order: DraftOrder): number {\n  return order.items.reduce((sum, i) => sum + i.product.priceCents * i.quantity, 0);\n}\n",
    },
  },
  {
    message: 'Run unit tests on every push',
    email: 'artifacts-ci@example.com',
    name: 'Artifacts CI',
    hoursAgo: 26,
    files: {
      '.ci/test.yml': 'on: push\nsteps:\n  - run: pnpm install\n  - run: pnpm test\n',
    },
  },
  {
    message: 'Cap quantities at 99 per line',
    email: 'priya@example.com',
    name: 'Priya Raman',
    hoursAgo: 20,
    files: {
      'src/orders.ts':
        "import type { Product } from './tools/catalog';\n\nexport const MAX_QUANTITY = 99;\n\nexport interface DraftOrder {\n  items: Array<{ product: Product; quantity: number }>;\n}\n\nexport function totalCents(order: DraftOrder): number {\n  return order.items.reduce((sum, i) => sum + i.product.priceCents * Math.min(i.quantity, MAX_QUANTITY), 0);\n}\n",
    },
  },
  {
    message: 'Update dependencies',
    email: 'deps-bot@example.com',
    name: 'Dependency bot',
    hoursAgo: 8,
    files: {
      'package.json': '{\n  "name": "storefront-agent",\n  "private": true,\n  "dependencies": {\n    "agents": "^0.2.0"\n  }\n}\n',
    },
  },
  {
    message: 'Document the order tools',
    email: 'sam@example.com',
    name: 'Sam Okafor',
    hoursAgo: 2,
    files: {
      'README.md':
        '# Storefront agent\n\nA Worker that answers product questions and drafts orders.\n\n## Tools\n\n- `productBySku`: one product from the catalog.\n- `totalCents`: the price of a draft order, at most 99 of each item.\n',
    },
  },
];

function buildFixture(): MockRepoFixture {
  const now = Math.floor(Date.now() / 1000);
  return {
    description: 'Storefront Worker built by people and agents together',
    // Each fixture commit is the full file set, so later steps layer over earlier ones.
    commits: steps.map((step, index) => ({
      message: step.message,
      author: { name: step.name, email: step.email },
      authoredAt: now - step.hoursAgo * HOUR,
      files: Object.fromEntries(steps.slice(0, index + 1).flatMap((s) => Object.entries(s.files))),
    })),
  };
}

export const mockRepos = { 'acme-agents': { 'storefront-agent': buildFixture() } };
