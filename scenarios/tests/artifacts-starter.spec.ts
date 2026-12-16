import { expect, test } from '@playwright/test';
import { watchPageErrors } from './helpers';

// templates/artifacts-starter on its sample data (`vite --mode mock`), served by the second webServer.
const STARTER = 'http://localhost:5191/';

test('the starter lists repos, opens one and shows a file', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await page.goto(STARTER);
  await page.getByRole('button', { name: 'agent-checkout-app' }).click();
  await expect(page.getByRole('heading', { name: 'agent-checkout-app', level: 2 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Contents of README.md' })).toContainText('Agent Checkout App');

  await page.getByRole('tree', { name: 'Files' }).getByRole('treeitem', { name: 'package.json' }).click();
  await expect(page.getByRole('region', { name: 'Contents of package.json' })).toContainText('"name"');
  pageErrors.expectNone();
});

test('the starter shows a commit diff and compares two branches', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await page.goto(STARTER);
  await page.getByRole('button', { name: 'agent-checkout-app' }).click();

  await page.getByRole('tab', { name: 'Commits' }).click();
  await page.getByRole('button', { name: 'Support promo codes and region-aware tax table' }).click();
  await expect(page.getByText('4 files changed')).toBeVisible();
  await expect(
    page.getByRole('tree', { name: 'Changed files' }).getByRole('treeitem', { name: /^worker\.ts/ }),
  ).toContainText('18 additions, 4 deletions');
  const workerDiff = page.getByRole('group', { name: 'Changes to worker.ts' });
  await expect(workerDiff).toContainText('Added');
  await expect(workerDiff).toContainText('Removed');

  await page.getByRole('tab', { name: 'Compare' }).click();
  await page.getByRole('combobox', { name: 'Compare' }).click();
  await page.getByRole('option', { name: 'feature/gift-cards' }).click();
  await expect(page.getByRole('group', { name: 'Changes to gift-cards.ts' })).toContainText('redeemGiftCard');
  pageErrors.expectNone();
});
