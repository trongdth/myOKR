import { test, expect, type Page } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// Regression (persistence rule 11): the Day plan Habits panel and the Habits
// screen used to save habits with a root-array overwrite (`d.habits = [...]`).
// On merge, that orphans any in-place edit another device made to the same
// list. Each test edits a habit "on the phone" from the same base, makes one
// UI write here, merges, and expects BOTH changes to survive.

const NOW = new Date('2026-05-20T12:00:00.000Z'); // Wednesday
const TODAY = '2026-05-20';
type HabitDoc = { habits: Array<{ id: string; name: string }> };

// 12:00Z must be the same local date as TODAY wherever the suite runs.
test.use({ timezoneId: 'UTC' });

async function seed(page: Page): Promise<number[]> {
  return page.evaluate(async (now) => {
    const habit = await import('/src/lib/habit-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const store = await import('/src/lib/automerge-storage.ts');
    await habit.saveHabits([
      { id: 'h-read', name: 'Read', status: 'in_progress', ticks: ['2026-05-18'], createdAt: now, updatedAt: now },
    ]);
    // An open task keeps the Day plan dashboard (and its Habits panel) on screen.
    await pomo.saveTasks([
      { id: 't-1', title: 'Write draft', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', createdAt: now },
    ]);
    window.localStorage.removeItem('myokr_today_plan');
    return Array.from(await store.getAutomergeBinary());
  }, NOW.toISOString());
}

function renamedOnPhone(base: number[]): number[] {
  let remote = Automerge.load<HabitDoc>(new Uint8Array(base));
  remote = Automerge.change(remote, d => {
    const h = d.habits.find(x => x.id === 'h-read');
    if (h) h.name = 'Read 20 pages';
  });
  return Array.from(Automerge.save(remote));
}

async function loadHabits(page: Page) {
  return page.evaluate(async () => {
    const habit = await import('/src/lib/habit-storage.ts');
    return habit.loadHabits();
  });
}

async function mergeAndLoad(page: Page, remoteBytes: number[]) {
  await page.evaluate(async (bytes) => {
    await (window as unknown as { __mergeExternalBinary: (b: Uint8Array) => Promise<Uint8Array> })
      .__mergeExternalBinary(new Uint8Array(bytes));
  }, remoteBytes);
  return loadHabits(page);
}

async function open(page: Page, section?: string) {
  await page.clock.setFixedTime(NOW);
  await page.addInitScript((s) => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    if (s) window.localStorage.setItem('myokr_active_section', s);
  }, section ?? '');
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const base = await seed(page);
  await page.reload();
  await page.waitForLoadState('networkidle');
  return base;
}

test.describe('habit writes keep edits from another device (rule 11 regression)', () => {
  test('Day plan Habits panel: ticking today keeps a rename made on the phone', async ({ page }) => {
    const base = await open(page);
    const remote = renamedOnPhone(base);

    await page.locator('.today-habit-item', { hasText: 'Read' }).click();
    await expect.poll(async () => (await loadHabits(page))[0]?.ticks).toContain(TODAY);

    const habits = await mergeAndLoad(page, remote);
    expect(habits).toHaveLength(1);
    expect(habits[0].name).toBe('Read 20 pages');
    expect(habits[0].ticks).toEqual(['2026-05-18', TODAY]);
  });

  test('Habits screen: ticking a cell keeps a rename made on the phone', async ({ page }) => {
    const base = await open(page, 'habits');
    const remote = renamedOnPhone(base);

    await page.locator('.habit-row', { hasText: 'Read' }).locator('.habit-cell.today').click();
    await expect.poll(async () => (await loadHabits(page))[0]?.ticks).toContain(TODAY);

    const habits = await mergeAndLoad(page, remote);
    expect(habits[0].name).toBe('Read 20 pages');
    expect(habits[0].ticks).toEqual(['2026-05-18', TODAY]);
  });

  test('Habits screen: changing status keeps a rename made on the phone', async ({ page }) => {
    const base = await open(page, 'habits');
    const remote = renamedOnPhone(base);

    const row = page.locator('.habit-row', { hasText: 'Read' });
    await row.hover();
    await row.locator('[aria-label^="Status of"]').click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Formed' }).click();
    await expect.poll(async () => (await loadHabits(page))[0]?.status).toBe('formed');

    const habits = await mergeAndLoad(page, remote);
    expect(habits[0]).toMatchObject({ name: 'Read 20 pages', status: 'formed' });
  });

  test('Habits screen: adding a habit keeps a rename made on the phone', async ({ page }) => {
    const base = await open(page, 'habits');
    const remote = renamedOnPhone(base);

    await page.locator('.habits-new-btn').click();
    await page.locator('.add-habit-input').fill('Walk');
    await page.locator('button:has-text("Add Habit")').click();
    await expect.poll(async () => (await loadHabits(page)).map(h => h.name)).toContain('Walk');

    const habits = await mergeAndLoad(page, remote);
    expect(habits.map(h => h.name)).toEqual(['Read 20 pages', 'Walk']);
  });
});

// Regression (rule 3): the Habits screen awaited each save before closing the
// add form, so a slow or stuck persistence queue left the form hanging open.
test.describe('Habits screen never waits on a save (rule 3 regression)', () => {
  test('adding a habit closes the form at once, even while the save queue is stuck', async ({ page }) => {
    await open(page, 'habits');
    type QueueHooks = { __getQueueInfoForTesting: () => { setIsUpdating: (v: boolean) => void } };
    await page.evaluate(() => (window as unknown as QueueHooks).__getQueueInfoForTesting().setIsUpdating(true));

    await page.locator('.habits-new-btn').click();
    await page.locator('.add-habit-input').fill('Walk');
    await page.locator('button:has-text("Add Habit")').click();

    await expect(page.locator('.add-habit-input')).toHaveCount(0, { timeout: 1000 });
    await expect(page.locator('.habit-row', { hasText: 'Walk' })).toBeVisible();
    // The save really is still stuck: the form closed without it.
    expect((await loadHabits(page)).map(h => h.name)).not.toContain('Walk');
    await page.evaluate(() => (window as unknown as QueueHooks).__getQueueInfoForTesting().setIsUpdating(false));
  });
});

// Show habit hands focus to a habit toggle: a held Enter must not tick it twice,
// while a held Tab must still move focus (the guard is for activation keys only).
test.describe('habit toggles and held keys', () => {
  test('a held Enter ticks once; a held Tab keeps moving focus', async ({ page }) => {
    await open(page);
    const row = page.locator('.today-habit-item', { hasText: 'Read' });
    await row.focus();
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter'); // auto-repeat
    await page.keyboard.up('Enter');
    await expect(row.locator('.today-habit-check-box')).toHaveClass(/checked/);
    await expect(row.locator('.today-habit-check-box')).not.toHaveClass(/unchecked/);

    // Hold Tab from the control just before the habit: the first press lands on
    // the habit, and the auto-repeat that follows must carry focus past it.
    await page.locator('.area-habits .today-icon-btn').focus();
    await page.keyboard.down('Tab');
    await expect(row).toBeFocused();
    await page.keyboard.down('Tab'); // auto-repeat, delivered to the habit
    await page.keyboard.up('Tab');
    await expect(row).not.toBeFocused();
  });
});
