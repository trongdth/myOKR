import { test, expect, type Page } from '@playwright/test';

async function bootApp(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
}

async function openHelp(page: Page) {
  await page.locator('.app-sidebar button[title="Help & tour"]').click();
  await expect(page.locator('.help-shell')).toBeVisible();
}

test.describe('Help & tour screen revamp — shell parity, quick-jump links & in-place Walkthrough dialog', () => {
  test.beforeEach(async ({ page }) => {
    await bootApp(page);
  });

  test('renders HELP & TOUR eyebrow, dynamic h1, and .plan-tab-strip tabs with one primary CTA per tab', async ({ page }) => {
    await openHelp(page);

    await expect(page.locator('.help-header .plan-header-eyebrow')).toHaveCount(0);
    await expect(page.locator('.help-header-title')).toHaveText('OKR guide');

    const tabs = page.locator('.help-tabs .plan-tab');
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(0)).toHaveText('OKR guide');
    await expect(tabs.nth(0)).toHaveClass(/active/);
    await expect(tabs.nth(1)).toHaveText('About');
    await expect(page.locator('.help-strip-meta')).toContainText('Local-first');

    // Legacy wrapper is gone
    await expect(page.locator('.help-app-container')).toHaveCount(0);

    // Strictly 1 solid .btn primary CTA on OKR guide tab
    await expect(page.locator('.help-shell .btn')).toHaveCount(1);
    await expect(page.locator('.help-shell .btn')).toContainText('Launch product tour');

    // Switch to About tab -> dynamic h1 updates and keeps strictly 1 solid .btn primary CTA
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveClass(/active/);
    await expect(page.locator('.help-header-title')).toHaveText('About myOKR');
    await expect(page.locator('.help-shell .btn')).toHaveCount(1);
    await expect(page.locator('.help-shell .btn')).toContainText('GitHub repository');

    // In-session tab persistence across section switches
    await page.locator('button[title="Day plan"]').first().click();
    await expect(page.locator('.focus-shell')).toBeVisible();
    await openHelp(page);
    await expect(page.locator('.help-header-title')).toHaveText('About myOKR');
  });

  test('matches Focus shell padding across 1280x800, 1024x720, and 820x640', async ({ page }) => {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1024, height: 720 },
      { width: 820, height: 640 },
    ]) {
      await page.setViewportSize(viewport);

      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: 'day-plan' }));
      });
      await expect(page.locator('.focus-shell-inner')).toBeVisible();
      const focusMetrics = await page.locator('.focus-shell-inner').evaluate((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          paddingTop: s.paddingTop,
          paddingRight: s.paddingRight,
          paddingBottom: s.paddingBottom,
          paddingLeft: s.paddingLeft,
          rowGap: s.rowGap,
          left: Math.round(r.left),
          width: Math.round(r.width),
        };
      });

      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: 'help' }));
      });
      await expect(page.locator('.help-shell-inner')).toBeVisible();
      const helpMetrics = await page.locator('.help-shell-inner').evaluate((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          paddingTop: s.paddingTop,
          paddingRight: s.paddingRight,
          paddingBottom: s.paddingBottom,
          paddingLeft: s.paddingLeft,
          rowGap: s.rowGap,
          left: Math.round(r.left),
          width: Math.round(r.width),
        };
      });

      expect(helpMetrics).toEqual(focusMetrics);
    }

    // Below 900px: single column re-stack and hidden right strip meta
    await expect(page.locator('.help-strip-meta')).toBeHidden();
    const colCount = await page.locator('.help-grid-body').evaluate((el) => {
      return getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length;
    });
    expect(colCount).toBe(1);
  });

  test('quick-jump links navigate directly to Objectives, Day plan, Weekly review, and Cloud sync', async ({ page }) => {
    await openHelp(page);

    await page.getByRole('button', { name: /Open Objectives/i }).click();
    await expect(page.locator('.okr-container')).toBeVisible();

    await openHelp(page);
    await page.getByRole('button', { name: /Open Day plan/i }).click();
    await expect(page.locator('.focus-shell')).toBeVisible();

    await openHelp(page);
    await page.getByRole('button', { name: /Open Weekly review/i }).click();
    await expect(page.locator('.progress-shell')).toBeVisible();

    await openHelp(page);
    await page.locator('.help-tabs .plan-tab', { hasText: 'About' }).click();
    await page.getByRole('button', { name: /Configure cloud sync/i }).click();
    await expect(page.locator('.settings-shell')).toBeVisible();
    await expect(page.locator('.settings-header-title')).toHaveText('Cloud sync');
  });

  test('Launch product tour opens native <dialog> Walkthrough in-place without reload and supports Back/Next/Esc', async ({ page }) => {
    await openHelp(page);

    // Plant an in-memory window marker to prove zero page reload happens
    await page.evaluate(() => {
      (window as unknown as Record<string, string>).__helpNoReloadMarker = 'alive';
    });

    await page.getByRole('button', { name: /Launch product tour/i }).click();

    const dialog = page.locator('dialog.walkthrough-overlay');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('open', '');

    // Confirm zero page reload
    const marker = await page.evaluate(() => (window as unknown as Record<string, string>).__helpNoReloadMarker);
    expect(marker).toBe('alive');

    // Logo uses SVG <LogoMark />, no legacy target emoji
    await expect(dialog.locator('.walkthrough-logo svg')).toBeVisible();
    await expect(dialog.locator('.walkthrough-logo')).not.toContainText('🎯');

    // The tour has no "Don't show again" checkbox, and relaunch mode labels the button "Done"
    await expect(dialog.locator('.walkthrough-dont-show')).toHaveCount(0);
    await expect(dialog.locator('.walkthrough-btn-start')).toHaveText('Done');

    // Desktop Back / Next slide controls work cleanly
    const backBtn = dialog.getByRole('button', { name: 'Previous slide' });
    const nextBtn = dialog.getByRole('button', { name: 'Next slide' });
    await expect(backBtn).toBeDisabled();
    await expect(nextBtn).toBeEnabled();

    await nextBtn.click();
    await expect(backBtn).toBeEnabled();
    await expect(dialog.locator('.walkthrough-dot').nth(1)).toHaveClass(/active/);

    await nextBtn.click();
    await expect(nextBtn).toBeDisabled();
    await expect(dialog.locator('.walkthrough-dot').nth(2)).toHaveClass(/active/);

    await backBtn.click();
    await expect(dialog.locator('.walkthrough-dot').nth(1)).toHaveClass(/active/);

    // Native Esc closes the <dialog> without overwriting persisted 'dismissed' state
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    const walkthroughState = await page.evaluate(async () => {
      const doc = await (window as unknown as { __getAutomergeDoc: () => Promise<{ walkthroughState?: string }> }).__getAutomergeDoc();
      return doc.walkthroughState;
    });
    expect(walkthroughState).toBe('dismissed');

    // Re-open and close via the top-right × button
    await page.getByRole('button', { name: /Launch product tour/i }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close tour' }).click();
    await expect(dialog).toHaveCount(0);
  });
});
