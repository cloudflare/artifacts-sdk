import { expect, test } from '@playwright/test';
import { resetBackend } from './helpers';

test('each tenant sees only its own repos and data', async ({ page }) => {
  await resetBackend(page);
  await page.goto('/apps/tenant-portal/');
  const tenantA = page.getByRole('region', { name: 'Repos in tenant-a' });
  await expect(tenantA.getByRole('button')).toHaveCount(4);
  expect((await tenantA.getByRole('button').allTextContents()).sort()).toEqual([
    'empty',
    'long-history',
    'monorepo',
    'storefront',
  ]);
  await tenantA.getByRole('button', { name: 'storefront' }).click();
  await expect(page.getByTestId('readme')).toContainText('Tenant A storefront.');

  // Swap session without remounting the provider: alice's cached tenant-a data must not
  // reach a signed-out visitor looking at the same namespace.
  await page.getByRole('button', { name: 'signed-out' }).click();
  await expect(page.getByRole('region', { name: 'Repos in tenant-a' })).toContainText('Sign in to view repositories');
  await expect(page.getByTestId('readme')).toHaveCount(0);

  await page.getByRole('button', { name: 'bob', exact: true }).click();
  const tenantB = page.getByRole('region', { name: 'Repos in tenant-b' });
  await tenantB.getByRole('button', { name: 'storefront' }).click();
  await expect(page.getByTestId('readme')).toHaveText('# Tenant B storefront\n');
});

test('policy errors reach the UI with the proxy message', async ({ page }) => {
  await page.goto('/apps/tenant-portal/');
  // Tampered namespace: alice asks for tenant-b.
  await page.getByText('Tampered URL').click();
  await expect(page.getByRole('region', { name: 'Repos in tenant-b' })).toContainText('alice cannot access tenant-b');

  // Read-only user tries a mutation.
  await page.getByRole('button', { name: 'bob', exact: true }).click();
  await page.getByRole('region', { name: 'Repos in tenant-b' }).getByRole('button', { name: 'storefront' }).click();
  await page.getByRole('button', { name: 'Create read token' }).click();
  await expect(page.getByTestId('mutation-error')).toHaveText('bob has read-only access');

  // No session at all.
  await page.getByRole('button', { name: 'signed-out' }).click();
  await expect(page.getByRole('region', { name: 'Repos in tenant-a' })).toContainText('Sign in to view repositories');
});

test('the proxy rejects traversal, account-wide listing, and unknown routes', async ({ request }) => {
  const asAlice = { headers: { 'X-Demo-User': 'alice' } };
  const traversal = await request.get(
    '/api/artifacts/namespaces/tenant-a/repos/storefront/raw/main/..%2f..%2fsecrets',
    asAlice
  );
  expect(traversal.status()).toBe(400);
  expect((await request.get('/api/artifacts/namespaces', asAlice)).status()).toBe(403);
  expect((await request.get('/api/artifacts/namespaces/tenant-a/admin', asAlice)).status()).toBe(400);

  const tree = await request.get('/api/artifacts/namespaces/tenant-a/repos/storefront/log', asAlice);
  expect(tree.status()).toBe(200);
  const head = ((await tree.json()) as { result: Array<{ treeHash: string }> }).result[0];
  const treeRes = await request.get(`/api/artifacts/namespaces/tenant-a/repos/storefront/tree/${head?.treeHash}`, asAlice);
  expect(treeRes.headers()['cache-control']).toBe('private, no-store');
});
