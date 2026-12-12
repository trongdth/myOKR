import { test, expect, type Page } from '@playwright/test';

/** Open the header cycle Select (custom-select ticket 04). */
async function openCycleMenu(page: Page) {
  const trigger = page.locator('[aria-label="Cycle"]');
  await trigger.click();
  const panel = page.locator('.sel-panel');
  await expect(panel).toBeVisible();
  return { trigger, panel };
}

test.describe('Clone cycle', () => {
  test.beforeEach(async ({ page }) => {
    // Set fixed time to May 2026 to align with the test's hardcoded assertions
    await page.clock.setFixedTime(new Date('2026-05-15T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
  });

  test('clones structure into new cycle with reset progress and preserves source', async ({ page }) => {
    await page.locator('button[title="Plan"]').click();
    await page.locator('button[title="Objectives"]').click();

    // Source cycle is the seeded May 2026 with overall progress 38%
    const { trigger, panel } = await openCycleMenu(page);
    await expect(trigger).toContainText('May 2026');
    await expect(page.locator('.okr-overall-text')).toHaveText('38%');

    // Clone via the footer action
    await panel.locator('.sel-row.sel-action', { hasText: 'Clone this cycle' }).click();

    // New cycle is auto-selected (June 2026 — month after May)
    await expect(trigger).toContainText('June 2026');

    // Objective titles cloned (visible at the collapsed header level)
    await expect(page.getByText('Ship myOKR v2.0')).toBeVisible();
    await expect(page.getByText('Improve Productivity')).toBeVisible();
    await expect(page.getByText('Build Engineering Culture')).toBeVisible();

    // All KR progress reset → overall computes to 0%
    await expect(page.locator('.okr-overall-text')).toHaveText('0%');

    // Switch back to source — progress is still intact (history not mutated)
    await openCycleMenu(page);
    await page.locator('.sel-panel .sel-row', { hasText: 'May 2026' }).click();
    await expect(page.locator('.okr-overall-text')).toHaveText('38%');
  });

  test('future + empty cycle can be deleted; current cycle cannot', async ({ page }) => {
    await page.locator('button[title="Plan"]').click();
    await page.locator('button[title="Objectives"]').click();
    const { trigger } = await openCycleMenu(page);
    await expect(trigger).toContainText('May 2026');

    // Current month (May 2026) is not deletable — no × button on its row
    const mayRow = page.locator('.sel-panel .sel-row', { hasText: 'May 2026' });
    await mayRow.hover();
    await expect(mayRow.locator('.sel-remove')).toHaveCount(0);

    // Create a future blank cycle (June 2026)
    await page.locator('.sel-panel .sel-row.sel-action', { hasText: 'New blank cycle' }).click();
    await expect(trigger).toContainText('June 2026');

    // June is future + empty — × button is present
    await openCycleMenu(page);
    const juneRow = page.locator('.sel-panel .sel-row', { hasText: 'June 2026' });
    await juneRow.hover();
    await expect(juneRow.locator('.sel-remove')).toBeVisible();

    // Delete June via confirm
    await juneRow.locator('.sel-remove').click();
    await page.locator('button:has-text("Delete")').click();

    // Active falls back to May 2026; June no longer in the menu
    await expect(trigger).toContainText('May 2026');
    await openCycleMenu(page);
    await expect(page.locator('.sel-panel .sel-row', { hasText: 'June 2026' })).toHaveCount(0);
  });
});

// Regression: cloneCycleStructure built each cloned key result field by field
// and left out habitId, so every cloned habit KR lost its habit and sat at 0%
// for the whole new cycle (mobile's cloneActiveCycle copies the whole KR map,
// so only desktop had the bug). The link must carry over; a KR without a habit
// must not gain an undefined habitId key (rule 7).
test('cloning a cycle keeps each habit key result linked to its habit', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const cloned = await page.evaluate(async () => {
    const okr = await import('/src/lib/okr-storage.ts');
    const at = '2026-05-01T00:00:00.000Z';
    const source = { id: 'c-may', name: 'May 2026', month: 4, year: 2026, isActive: true, createdAt: at };
    const objectives = [{ id: 'o-health', cycleId: 'c-may', title: 'Health', order: 0, createdAt: at }];
    const keyResults = [
      {
        id: 'kr-meditate', objectiveId: 'o-health', title: 'Meditate 20 days', targetValue: 20, currentValue: 12,
        unit: 'ticks', confidence: 'on_track', completionMode: 'habit', habitId: 'h-meditate', order: 0,
        createdAt: at, updatedAt: at,
      },
      {
        id: 'kr-weigh', objectiveId: 'o-health', title: 'Weigh in weekly', targetValue: 4, currentValue: 2,
        unit: 'times', confidence: 'not_set', completionMode: 'manual', order: 1, createdAt: at, updatedAt: at,
      },
    ];
    const result = okr.cloneCycleStructure(source as never, objectives as never, keyResults as never, 5, 2026);
    return result.keyResults.map(kr => ({
      title: kr.title,
      habitId: kr.habitId ?? null,
      hasHabitKey: Object.prototype.hasOwnProperty.call(kr, 'habitId'),
      currentValue: kr.currentValue,
    }));
  });

  expect(cloned).toEqual([
    { title: 'Meditate 20 days', habitId: 'h-meditate', hasHabitKey: true, currentValue: 0 },
    { title: 'Weigh in weekly', habitId: null, hasHabitKey: false, currentValue: 0 },
  ]);
});
