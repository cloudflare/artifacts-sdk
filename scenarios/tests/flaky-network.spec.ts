import { expect, test } from '@playwright/test';
import { backendRequests, resetBackend, watchPageErrors } from './helpers';

test('transient 503s are retried and the file still loads', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await resetBackend(page);
  await page.goto('/apps/flaky-network/?fault=flaky');
  await page.getByRole('button', { name: 'Fast file' }).click();
  await expect(page.getByTestId('shown-file')).toHaveAttribute('data-path', 'README.md', { timeout: 10_000 });
  const fileRequests = (await backendRequests(page)).filter((r) => r.path.endsWith('/file'));
  expect(fileRequests.map((r) => r.status)).toEqual([503, 503, 200]);
  pageErrors.expectNone({ allowStatuses: [503] });
});

test('a hard outage shows an error instead of spinning forever', async ({ page }) => {
  await resetBackend(page);
  await page.goto('/apps/flaky-network/?fault=down');
  await page.getByRole('button', { name: 'Fast file' }).click();
  await expect(page.getByText('Injected 503')).toBeVisible({ timeout: 10_000 });
});

test('a slow response for an earlier click never replaces the latest file', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await resetBackend(page);
  await page.goto('/apps/flaky-network/?fault=none');
  await page.getByRole('button', { name: 'Slow file' }).click();
  await page.getByRole('button', { name: 'Fast file' }).click();
  await expect(page.getByTestId('shown-file')).toHaveAttribute('data-path', 'README.md');
  await page.waitForTimeout(1200); // let the slow response land
  await expect(page.getByTestId('shown-file')).toHaveAttribute('data-path', 'README.md');

  // Unmounting mid-request must not throw or warn.
  await page.getByRole('button', { name: 'Slow file' }).click();
  await page.getByRole('button', { name: 'Unmount viewer' }).click();
  await page.waitForTimeout(1200);
  pageErrors.expectNone();
});
