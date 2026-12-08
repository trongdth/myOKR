import { test, expect, type Page } from '@playwright/test';

const FIXED = '2026-05-24T12:00:00.000Z';

async function bootApp(page: Page) {
  await page.clock.setFixedTime(new Date(FIXED));
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.app-sidebar')).toBeVisible();
}

async function navigateSection(page: Page, section: string) {
  await page.evaluate((sec) => {
    window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: sec }));
  }, section);
}

test.describe('Obsidian Studio v2 desktop layout invariants', () => {
  test('Session clock commands center stage on 1280x800 (zero scroll) and scales up on tall displays', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await bootApp(page);
    await navigateSection(page, 'session');

    const ring = page.locator('.timer-ring-container');
    const digits = page.locator('.timer-digits');
    const startBtn = page.locator('.timer-controls button.btn');
    const bottomBar = page.locator('.session-bottom-bar');
    await expect(ring).toBeVisible();
    await expect(startBtn).toBeVisible();
    await expect(bottomBar).toBeVisible();

    const ring800 = await ring.boundingBox();
    const digits800 = parseFloat(await digits.evaluate((el) => getComputedStyle(el).fontSize));
    const startBox = await startBtn.boundingBox();
    const bottomBox = await bottomBar.boundingBox();
    expect(ring800!.width).toBeGreaterThanOrEqual(320);
    expect(digits800).toBeGreaterThanOrEqual(72);
    expect(startBox!.y + startBox!.height).toBeLessThanOrEqual(800);
    expect(bottomBox!.y + bottomBox!.height).toBeLessThanOrEqual(800);

    const overflowPx = await page.evaluate(() => {
      const main = document.querySelector('.app-main') as HTMLElement | null;
      return main ? main.scrollHeight - main.clientHeight : 0;
    });
    expect(overflowPx).toBeLessThanOrEqual(1);

    // On a tall desktop monitor (like 1280x1150), the clock scales boldly to anchor the canvas
    await page.setViewportSize({ width: 1280, height: 1150 });
    const ringTall = await ring.boundingBox();
    const digitsTall = parseFloat(await digits.evaluate((el) => getComputedStyle(el).fontSize));
    expect(ringTall!.width).toBeGreaterThanOrEqual(440);
    expect(digitsTall).toBeGreaterThanOrEqual(98);
  });

  test('Analytics W1 week labels sit cleanly below bar tracks with zero overlap', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await bootApp(page);

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const now = new Date();
      const cycle = {
        id: 'c-w1',
        name: 'May cycle',
        month: now.getMonth(),
        year: now.getFullYear(),
        isActive: true,
        createdAt: now.toISOString(),
      };
      await okr.saveCycles([cycle]);
      const mondays = okr.getMondaysForCycle(cycle).slice().reverse();
      await pomo.saveHistory([
        { date: mondays[0], completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 1, sessions: [] },
        ...(mondays[1] ? [{ date: mondays[1], completedPomodoros: 35, totalFocusMinutes: 875, tasksCompleted: 6, sessions: [] }] : []),
      ] as any);
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    });

    await navigateSection(page, 'analytics');
    const cols = page.locator('.sessions-bar-col.weekly');
    await expect(cols.first()).toBeVisible();
    const count = await cols.count();
    expect(count).toBeGreaterThanOrEqual(4);

    for (let i = 0; i < count; i++) {
      const col = cols.nth(i);
      const valBox = await col.locator('.sessions-bar-val').boundingBox();
      const trackBox = await col.locator('.sessions-bar-track').boundingBox();
      const dayBox = await col.locator('.sessions-bar-day').boundingBox();
      expect(valBox).not.toBeNull();
      expect(trackBox).not.toBeNull();
      expect(dayBox).not.toBeNull();

      expect(dayBox!.y).toBeGreaterThanOrEqual(trackBox!.y + trackBox!.height - 1);
      expect(valBox!.y + valBox!.height).toBeLessThanOrEqual(trackBox!.y + 1);
    }
  });

  test('all 5 nav groups share identical shell geometry across 1280x800 and 1024x720 with zero eyebrows', async ({ page }) => {
    await bootApp(page);

    const targets: Array<{ section: string; selector: string }> = [
      { section: 'day-plan', selector: '.focus-shell-inner' },
      { section: 'session', selector: '.focus-shell-inner' },
      { section: 'habits', selector: '.focus-shell-inner' },
      { section: 'tasks', selector: '.tasks-view-container' },
      { section: 'objectives', selector: '.okr-container' },
      { section: 'done', selector: '.done-view-container' },
      { section: 'analytics', selector: '.progress-shell-inner' },
      { section: 'objectives-progress', selector: '.progress-shell-inner' },
      { section: 'weekly-review', selector: '.progress-shell-inner' },
      { section: 'settings', selector: '.settings-shell-inner' },
      { section: 'help', selector: '.help-shell-inner' },
    ];

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1024, height: 720 },
    ]) {
      await page.setViewportSize(viewport);
      let baseline: Record<string, string | number> | null = null;

      for (const { section, selector } of targets) {
        await navigateSection(page, section);
        const shell = page.locator(selector);
        await expect(shell).toBeVisible();
        await expect(page.locator('.plan-header-eyebrow')).toHaveCount(0);

        const metrics = await shell.evaluate((el) => {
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

        if (!baseline) {
          baseline = metrics;
        } else {
          expect(metrics, `${section} @ ${viewport.width}x${viewport.height}`).toEqual(baseline);
        }
      }
    }

    // No ambient body::before glow blob
    const bodyBeforeContent = await page.evaluate(() => getComputedStyle(document.body, '::before').content);
    expect(bodyBeforeContent).toBe('none');
  });
});
