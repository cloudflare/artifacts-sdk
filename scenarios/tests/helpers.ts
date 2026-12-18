import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Fails the test on any console error or uncaught exception, the way a user would notice a broken page. */
export function watchPageErrors(page: Page) {
  const errors: Array<string> = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(message.text());
    }
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  return {
    errors,
    /** `allowStatuses` skips the browser's own log line for HTTP errors the test expects. */
    expectNone: (options: { allowStatuses?: ReadonlyArray<number> } = {}) => {
      const unexpected = errors.filter(
        (e) => !(options.allowStatuses ?? []).some((status) => e.includes(`status of ${status}`))
      );
      expect(unexpected, unexpected.join('\n')).toEqual([]);
    },
  };
}

export async function resetBackend(page: Page) {
  await page.request.get('/__scenario/reset');
}

export async function backendRequests(page: Page) {
  const res = await page.request.get('/__scenario/requests');
  return (await res.json()) as Array<{ method: string; path: string; status: number }>;
}

/** Selects lines in the agent workspace's code view by clicking line numbers (shift-click extends). */
export async function selectLines(page: Page, start: number, end: number) {
  await page.getByRole('button', { name: `Line ${start}`, exact: true }).click();
  if (end !== start) {
    await page.getByRole('button', { name: `Line ${end}`, exact: true }).click({ modifiers: ['Shift'] });
  }
}
