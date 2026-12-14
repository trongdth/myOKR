import { test, expect } from '@playwright/test';

async function waitForApp(page: import('@playwright/test').Page) {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
}

test.describe('Walkthrough dismissal', () => {
  test('Get Started closes the overlay even when the background save is stuck', async ({ page }) => {
    await waitForApp(page);

    // Force walkthroughState to 'not_seen' and reload so the overlay renders on next load.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('force not_seen', (d: any) => {
        d.walkthroughState = 'not_seen';
      });
      await (window as any).__flushAutomergeQueue(2000);
    });
    await waitForApp(page);

    const overlay = page.locator('.walkthrough-overlay');
    await expect(overlay).toBeVisible();

    // Simulate a stuck persistence queue (e.g. a hung/rejected saveWalkthroughState call).
    await page.evaluate(() => {
      (window as any).__getQueueInfoForTesting().setIsUpdating(true);
    });

    await page.locator('.walkthrough-btn-start').click();

    // The overlay must close immediately, without waiting on the stuck save.
    await expect(overlay).toHaveCount(0, { timeout: 1000 });

    // Cleanup so the stuck queue doesn't leak into other tests.
    await page.evaluate(() => {
      (window as any).__getQueueInfoForTesting().setIsUpdating(false);
    });
  });
});

// RFC 0004: the tour shows by itself only on a first launch. A tour that was
// seen used to come back at random (15% of launches), a surprise popup.
test.describe('When the tour shows on its own', () => {
  test('only before it was ever seen, never at random after', async ({ page }) => {
    await waitForApp(page);
    const shown = await page.evaluate(async () => {
      const { shouldShowWalkthrough } = await import('/src/lib/okr-storage.ts');
      return {
        // 300 launches: a 15% chance each makes "none came back" impossible on the old code.
        seenCameBack: Array.from({ length: 300 }, () => shouldShowWalkthrough('seen')).filter(Boolean).length,
        dismissed: shouldShowWalkthrough('dismissed'),
        notSeen: shouldShowWalkthrough('not_seen'),
      };
    });
    expect(shown).toEqual({ seenCameBack: 0, dismissed: false, notSeen: true });
  });

  test('the first-launch tour has no "Don\'t show again" and is saved as seen', async ({ page }) => {
    await waitForApp(page);
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('force not_seen', (d: any) => {
        d.walkthroughState = 'not_seen';
      });
      await (window as any).__flushAutomergeQueue(2000);
    });
    await waitForApp(page);

    const overlay = page.locator('.walkthrough-overlay');
    await expect(overlay).toBeVisible();
    // A seen tour never returns by itself, so there is nothing for a checkbox to choose.
    await expect(overlay.getByText("Don't show again")).toHaveCount(0);

    await page.locator('.walkthrough-btn-start').click();
    await expect(overlay).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(async () => (await (window as any).__getAutomergeDoc()).walkthroughState))
      .toBe('seen');
  });
});
