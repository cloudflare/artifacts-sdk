import { expect, test } from '@playwright/test';
import { resetBackend, selectLines, watchPageErrors } from './helpers';

test('line selections from two revisions reach the agent prompt with pinned citations', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await resetBackend(page);
  await page.goto('/apps/agent-workspace/');
  const revision = page.getByLabel('Revision');
  await expect(revision.locator('option')).toHaveCount(3);
  const headSha = (await revision.inputValue()).slice(0, 7);

  await selectLines(page, 4, 5);
  await expect(page.getByText(`src/cart.ts:L4-L5@${headSha}`)).toBeVisible();
  await page.getByRole('button', { name: 'Add to context' }).click();

  // Switching revision must not carry the old selection over.
  const firstSha = await revision.locator('option').last().getAttribute('value');
  await revision.selectOption(firstSha ?? '');
  await expect(page.getByRole('button', { name: 'Add to context' })).toHaveCount(0);
  await selectLines(page, 2, 2);
  await page.getByRole('button', { name: 'Add to context' }).click();

  const tray = page.getByRole('list', { name: 'Agent context' });
  await expect(tray.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Ask agent' }).click();

  const prompt = page.getByTestId('agent-prompt');
  await expect(prompt).toContainText(`### src/cart.ts:L4-L5@${headSha}`);
  await expect(prompt).toContainText('const sum = items.reduce((a, b) => a + b, 0);');
  await expect(prompt).toContainText(`### src/cart.ts:L2@${firstSha?.slice(0, 7)}`);
  await expect(prompt).toContainText('return items.reduce((a, b) => a + b, 0);');
  await expect(tray.getByRole('listitem')).toHaveCount(0);
  pageErrors.expectNone();
});

test('unicode and deeply nested paths open through the proxy', async ({ page }) => {
  const pageErrors = watchPageErrors(page);
  await page.goto('/apps/agent-workspace/');
  const file = page.getByLabel('File');
  await file.selectOption('docs/über guide.md');
  await expect(page.locator('[data-line="1"]').first()).toContainText('Über guide');
  await file.selectOption('src/features/checkout/steps/payment/providers/stripe/webhooks/handler.ts');
  await expect(page.locator('[data-line="1"]').first()).toContainText('export async function handle');
  pageErrors.expectNone();
});
