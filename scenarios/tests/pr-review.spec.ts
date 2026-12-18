import { expect, test } from '@playwright/test';
import { resetBackend, watchPageErrors } from './helpers';

test('a 120-file branch compare lists every change with the right status, from the merge base', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await resetBackend(page);
  await page.goto('/apps/pr-review/');
  // 80 modified + 20 added + 10 deleted + 10 renamed (exact renames detected by blob hash).
  await expect(page.getByTestId('stats')).toContainText('120 files', { timeout: 15_000 });
  await expect(page.getByTestId('commits')).toHaveText('1 commit');
  // Main's later commit is not part of the branch, so it must not show as deleted.
  await expect(page.getByRole('button', { name: 'docs/ROADMAP.md' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'modified (80)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'added (20)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'deleted (10)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'renamed (10)' })).toBeVisible();

  const readyMs = Number(await page.getByTestId('ready-ms').textContent());
  expect(readyMs, 'compare of 400-file trees should finish quickly').toBeLessThan(5000);

  await page.getByRole('button', { name: 'renamed (10)' }).click();
  const files = page.getByRole('list', { name: 'Changed files' }).getByRole('listitem');
  await expect(files).toHaveCount(10);
  await expect(files.first()).toContainText('module-');
  await expect(files.first()).toContainText('→');

  await page.getByRole('button', { name: /^All/ }).click();
  // Picking a file opens its diff: path, counts and the added line.
  await page.getByRole('list', { name: 'Changed files' }).getByRole('button', { name: 'packages/pkg-0/src/module-0.ts' }).click();
  const diff = page.locator('[data-diff-path="packages/pkg-0/src/module-0.ts"]');
  await expect(diff).toContainText('module-0.ts');
  await expect(diff).toContainText('+1 −0');
  await expect(diff).toContainText('export const changed0 = true;');

  await page.getByLabel(/^Viewed /).first().check();
  await page.getByLabel(/^Viewed /).nth(1).check();
  await expect(page.getByTestId('progress')).toHaveText('2/120 viewed');
  pageErrors.expectNone();
});

test('binary and rename changes render in the storefront history', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await page.goto('/apps/pr-review/?repo=storefront&base=v1.0.0&head=main');
  await expect(page.getByTestId('commits')).toHaveText('2 commits');
  await expect(page.getByTestId('stats')).toBeVisible();
  const list = page.getByRole('list', { name: 'Changed files' });
  await list.getByRole('button', { name: 'assets/logo.png' }).click();
  await expect(page.locator('[data-diff-path="assets/logo.png"]')).toContainText('Binary file not shown.');
  await expect(list.getByRole('button', { name: 'src/legacy/discounts.ts → src/pricing/discounts.ts' })).toBeVisible();
  await list.getByRole('button', { name: 'src/generated/catalog.ts' }).click();
  await expect(page.locator('[data-diff-path="src/generated/catalog.ts"]')).toContainText('catalog.ts');
  pageErrors.expectNone();
});
