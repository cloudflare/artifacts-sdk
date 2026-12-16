import { expect, test } from '@playwright/test';
import { backendRequests, resetBackend, watchPageErrors } from './helpers';

test('widgets on one page keep sessions apart and share requests within a provider', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await resetBackend(page);
  await page.goto('/apps/embedded-widgets/');
  await expect(page.getByTestId('widget-a1')).toContainText('Tenant A storefront.');
  await expect(page.getByTestId('widget-a2')).toContainText('Tenant A storefront.');
  await expect(page.getByTestId('widget-b')).toContainText('# Tenant B storefront');
  await expect(page.getByTestId('widget-a1')).toContainText('3 commits');
  await expect(page.getByTestId('widget-b')).toContainText('1 commits');
  // Same namespace, different session: bob must get his own 403, not ops' cached README.
  await expect(page.getByTestId('widget-bob')).toContainText('bob cannot access tenant-a');

  const readmeFetches = (await backendRequests(page)).filter(
    (r) => r.path === '/api/artifacts/namespaces/tenant-a/repos/storefront/file' && r.status === 200
  );
  // Two widgets in the ops provider, under React StrictMode, still fetch the README once.
  expect(readmeFetches).toHaveLength(1);
  pageErrors.expectNone({ allowStatuses: [403] });
});
