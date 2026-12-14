import { test, expect, type Page } from '@playwright/test';

// RFC 0004 on the Day plan: the cold-start prompt (the first week of a cycle with
// nothing moved) in the shared prompt slot, and the first-progress line. June 2026
// opens Monday Jun 1, so the prompt's window is Jun 1 to Jun 7.

const JUN_2 = new Date('2026-06-02T12:00:00.000Z');
const JUN_3 = new Date('2026-06-03T12:00:00.000Z'); // Wednesday
const JUN_4 = new Date('2026-06-04T12:00:00.000Z');
const JUN_5 = new Date('2026-06-05T12:00:00.000Z');
const JUN_7 = new Date('2026-06-07T12:00:00.000Z'); // day 7, the last day of the window
const JUN_8 = new Date('2026-06-08T12:00:00.000Z');
const MON_DEC_7 = new Date('2026-12-07T12:00:00.000Z');
const TUE_DEC_8 = new Date('2026-12-08T12:00:00.000Z');
const AT = '2026-06-01T00:00:00.000Z';
const FRESH_STATE = { v: 1, setupDone: false, handledOn: null, coldStart: null, zeroSeen: null, firstMove: null };

type Loose = Record<string, any>;

interface Seed {
  krs?: Loose[];
  tasks?: Loose[];
  habits?: Loose[];
  history?: Loose[];
  withMay?: boolean;
  /** The cycle the key results belong to; June 2026 by default. */
  cycle?: Loose;
  /** Last week is reviewed, so the weekly review prompt stays out of the slot. */
  reviewed?: boolean;
  /** Exact reviews, instead of `reviewed`. */
  reviews?: Loose[];
}

const kr = (id: string, mode: string, extra: Loose = {}) => ({
  id, objectiveId: 'o-write', title: `KR ${id}`, targetValue: 20, currentValue: 0, unit: 'pomodoros',
  confidence: 'not_set', completionMode: mode, order: 0, createdAt: AT, updatedAt: AT, ...extra,
});
const FOCUS = kr('kr-focus', 'focus_pomodoros', { title: 'Finish 20 focus pomodoros' });
const ESSAYS = kr('kr-essays', 'completed_tasks', { title: 'Write four essays', targetValue: 4, unit: 'essays' });
const MEDITATE = kr('kr-med', 'habit', { title: 'Meditate 20 days', targetValue: 20, unit: 'ticks', habitId: 'h-med' });
const HABIT = { id: 'h-med', name: 'Meditate', status: 'in_progress', ticks: [], createdAt: AT, updatedAt: AT };

const openTask = (id: string, title: string, extra: Loose = {}) => ({
  id, title, estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today',
  createdAt: AT, todos: [], comments: [], ...extra,
});
const PLAN_WEEK = openTask('t-plan', 'Plan the week');

async function seed(page: Page, s: Seed) {
  await page.evaluate(async ({ s, at }) => {
    const okr = await import('/src/lib/okr-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const habit = await import('/src/lib/habit-storage.ts');
    const may = '2026-05-01T00:00:00.000Z';
    const cycle = s.cycle ?? { id: 'c-jun', name: 'June 2026', month: 5, year: 2026, isActive: true, createdAt: at };
    await okr.saveCycles([
      ...(s.withMay ? [{ id: 'c-may', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: may }] : []),
      cycle,
    ] as never);
    await okr.saveObjectives([
      ...(s.withMay ? [{ id: 'o-write-may', cycleId: 'c-may', title: 'Write more', order: 0, createdAt: may }] : []),
      { id: 'o-write', cycleId: cycle.id, title: 'Write more', order: 0, createdAt: at },
    ] as never);
    await okr.saveKeyResults([
      ...(s.withMay ? [{
        id: 'kr-essays-may', objectiveId: 'o-write-may', title: 'Write four essays', targetValue: 4, currentValue: 0,
        unit: 'essays', confidence: 'not_set', completionMode: 'completed_tasks', order: 0, createdAt: may, updatedAt: may,
      }] : []),
      ...s.krs!,
    ] as never);
    await okr.saveReviews((s.reviews ? s.reviews : s.reviewed ? [{
      id: 'r-may-25', weekStartDate: '2026-05-25', weekEndDate: '2026-05-31', cycleId: cycle.id,
      completedAt: '2026-06-01T09:00:00.000Z', entries: [], prompts: [],
      pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
    }] : []) as never);
    await habit.saveHabits((s.habits ?? []) as never);
    await pomo.saveTasks((s.tasks ?? []) as never);
    await pomo.saveHistory((s.history ?? []) as never);
    for (const key of ['myokr_today_plan', 'myokr_drift_nudge_dismissed', 'myokr_day_plan_prompt', 'myokr_review_nudge_state']) {
      window.localStorage.removeItem(key);
    }
  }, { s: { reviewed: true, ...s, krs: s.krs ?? [FOCUS] }, at: AT });
}

let opens = 0;

/**
 * Seed, then load Day plan at `when`. The first load shows Help, so the mock's own
 * data never meets Day plan and the device-local state it writes (a pinned prompt, a
 * zero sighting); the page that is seeded is not the page under test. Each call resets
 * that state once, whatever an earlier call in the same test left behind.
 */
async function open(page: Page, s: Seed = {}, when = JUN_3) {
  await page.clock.setFixedTime(when);
  await page.addInitScript(({ state, token }) => {
    if (window.sessionStorage.getItem(token) !== null) return; // a reload of this call's page
    window.sessionStorage.setItem(token, '1');
    window.localStorage.setItem('myokr_active_section', 'help');
    window.localStorage.setItem('myokr_first_win_state', JSON.stringify(state));
  }, { state: FRESH_STATE, token: `open-${++opens}` });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seed(page, s);
  await page.evaluate(() => window.localStorage.setItem('myokr_active_section', 'day-plan'));
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.today-dashboard')).toBeVisible();
  await settled(page);
}

async function reloadAt(page: Page, when: Date) {
  await page.clock.setFixedTime(when);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.today-dashboard')).toBeVisible();
  await settled(page);
}

/** The day's data is in, so a prompt that is going to show has: assertions that something is NOT there mean something. */
const settled = (page: Page) => expect(page.locator('.today-dashboard')).toHaveAttribute('data-slot-ready', 'true');

const firstWinState = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('myokr_first_win_state') ?? 'null'));
const storedTasks = (page: Page) => page.evaluate(async () => (await import('/src/lib/pomodoro-storage.ts')).loadTasks());

const strip = (page: Page) => page.locator('.drift-nudge[data-prompt="cold-start"]');
const reviewStrip = (page: Page) => page.locator('.review-nudge');

test.use({ timezoneId: 'UTC' });

test.describe('RFC 0004 cold-start prompt on Day plan', () => {
  test('names the key result, says what moves it, and offers a starter task without claiming a lapse', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Finish 20 focus pomodoros');
    await expect(strip(page).locator('.drift-nudge-status')).toHaveText('Not started');
    await expect(strip(page).locator('.drift-nudge-summary')).toHaveText(
      'No progress yet this cycle. One focus session gets it moving. Add a starter task for today?',
    );
    await expect(strip(page).getByRole('button', { name: 'Add starter task' })).toBeVisible();
    await expect(strip(page).getByRole('button', { name: 'Not this cycle' })).toBeVisible();
    await expect(strip(page)).not.toContainText(/tick for two days|lapsed|behind|at risk/i);
    // It sits above the NOW card, in the slot.
    const stripBox = await strip(page).boundingBox();
    const nowBox = await page.locator('.today-now-card, .today-now').first().boundingBox();
    expect(stripBox && nowBox && stripBox.y < nowBox.y).toBe(true);
    // It is the one prompt the slot shows, and the day counts toward its 3 shown days.
    await expect(page.locator('.drift-nudge')).toHaveCount(1);
    await expect.poll(async () => (await firstWinState(page)).coldStart?.shownOn).toEqual(['2026-06-03']);
  });

  test('the hint follows the key result: tasks and habits', async ({ page }) => {
    await open(page, { krs: [ESSAYS], tasks: [PLAN_WEEK] });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('Finishing one task gets it moving.');

    await open(page, { krs: [MEDITATE], habits: [HABIT], tasks: [PLAN_WEEK] });
    await expect(strip(page).locator('.drift-nudge-summary')).toHaveText('No progress yet this cycle. One tick of Meditate gets it moving.');
    await expect(strip(page).getByRole('button', { name: 'Show habit' })).toBeVisible();
  });

  test('Add starter task makes the new task NOW, linked to the key result', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await expect(input).toBeFocused();
    await input.fill('Outline essay 1');
    await input.press('Enter');

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to today.');
    await expect(strip(page)).toHaveCount(0);
    await expect(page.locator('.today-now-title')).toHaveText('Outline essay 1');
    await expect(page.locator('.today-upnext-title').first()).toHaveText('Plan the week');
    await expect(page.locator('.today-btn-start')).toBeFocused();
    expect((await storedTasks(page)).find(t => t.title === 'Outline essay 1')).toMatchObject({
      keyResultId: 'kr-focus', estimatedPomodoros: 1, category: 'do', bucket: 'today',
    });
    // The prompt's own rescue is not drift's: nothing is snoozed or backed off.
    expect(await page.evaluate(() => localStorage.getItem('myokr_drift_nudge_dismissed'))).toBeNull();
  });

  test('while a session is running, a rescue task goes right after NOW instead of taking it', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await page.locator('.today-btn-start').click(); // Session opens on the NOW task
    await page.locator('.timer-section button:has-text("Start")').click();
    await expect(page.locator('.timer-section button:has-text("Pause")')).toBeVisible();
    await page.locator('[title="Day plan"]').first().click();
    await expect(strip(page)).toBeVisible(); // the running task is not linked to the key result

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Outline essay 1');
    await input.press('Enter');

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to Up next.');
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');
    await expect(page.locator('.today-upnext-title').first()).toHaveText('Outline essay 1');
  });

  test('the starter form keeps its key result when a sync would otherwise change the strip', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Outline essay 1');

    // A sync brings in a linked task that joins today's plan: the key result now counts as acted on,
    // but the open form must not vanish with the typed title.
    await page.evaluate(async (at) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await pomo.appendTask({
        id: 't-phone', title: 'Essay from phone', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false,
        category: 'do', bucket: 'today', keyResultId: 'kr-focus', createdAt: at,
      });
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    }, AT);
    await expect(page.locator('.today-upnext-title, .today-now-title', { hasText: 'Essay from phone' })).toBeVisible();
    await expect(input).toHaveValue('Outline essay 1');

    await input.press('Enter');
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1"');
    await expect.poll(async () => (await storedTasks(page)).find(t => t.title === 'Outline essay 1')?.keyResultId).toBe('kr-focus');
  });

  test('a starter task that could not be saved gives the strip back', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Outline essay 1');
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().refuseNextUpdates(1));
    await input.press('Enter');

    await expect(page.locator('.today-live-region')).toContainText('Couldn\'t save "Outline essay 1". Try again.');
    await expect(strip(page)).toBeVisible(); // the slot was given back, so the prompt can be used again
    expect((await storedTasks(page)).some(t => t.title === 'Outline essay 1')).toBe(false);
    expect((await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_day_plan_prompt') ?? '{}'))).outcome).toBe('shown');
  });

  test('a move that failed leaves the plan alone and gives the strip back', async ({ page }) => {
    await open(page, {
      withMay: true,
      tasks: [PLAN_WEEK, openTask('t-may', 'Essay 3', { keyResultId: 'kr-essays-may', bucket: 'backlog' })],
      krs: [ESSAYS],
    });
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().refuseNextUpdates(1));
    await strip(page).getByRole('button', { name: 'Move to this cycle' }).click();

    await expect(page.locator('.today-live-region')).toContainText('Couldn\'t move "Essay 3". Try again.');
    await expect(strip(page)).toBeVisible();
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week'); // it is not NOW: it was never moved
    expect((await storedTasks(page)).find(t => t.id === 't-may')?.keyResultId).toBe('kr-essays-may');
    // Nor is it first in the saved plan, which is what the next load shows (the screen alone would hide that).
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_today_plan') ?? 'null'));
    expect(saved?.taskIds?.[0]).toBe('t-plan');
  });

  test('while a session is running, Add to today puts the linked task right after NOW', async ({ page }) => {
    // Five 3-pomodoro Do tasks fill the 13-pomodoro budget; the linked Decide task is left out of the plan.
    const busy = [1, 2, 3, 4, 5].map(i => openTask(`t-busy-${i}`, `Busy ${i}`, { estimatedPomodoros: 3 }));
    const essay = openTask('t-essay', 'Draft essay 2', { category: 'decide', bucket: 'backlog', keyResultId: 'kr-focus' });
    await open(page, { tasks: [...busy, essay] });
    const running = await page.locator('.today-now-title').textContent();
    await page.locator('.today-btn-start').click();
    await page.locator('.timer-section button:has-text("Start")').click();
    await expect(page.locator('.timer-section button:has-text("Pause")')).toBeVisible();
    await page.locator('[title="Day plan"]').first().click();
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('Add "Draft essay 2" to today?');

    await strip(page).getByRole('button', { name: 'Add to today' }).click();

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Draft essay 2" to Up next');
    await expect(page.locator('.today-now-title')).toHaveText(running!);
    await expect(page.locator('.today-upnext-title').first()).toHaveText('Draft essay 2');
  });

  test('a running break is not a session in progress: the rescue task takes NOW', async ({ page }) => {
    // With auto-start a break follows every pomodoro, and the timer runs through it. NOW is free then.
    await open(page, { tasks: [PLAN_WEEK] });
    await page.locator('[title="Session"]').first().click();
    await page.locator('button.session-tab:has-text("Short Break")').click();
    await page.locator('.timer-section button:has-text("Start")').click();
    await expect(page.locator('.timer-section button:has-text("Pause")')).toBeVisible();
    await page.locator('[title="Day plan"]').first().click();
    await expect(strip(page)).toBeVisible();

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Outline essay 1');
    await input.press('Enter');

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to today.');
    await expect(page.locator('.today-now-title')).toHaveText('Outline essay 1');
  });

  test('while a session is paused after it was started today, the rescue task still goes right after NOW', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await page.locator('.today-btn-start').click(); // Session opens on the NOW task
    await page.locator('.timer-section button:has-text("Start")').click();
    await page.locator('.timer-section button:has-text("Pause")').click();
    await expect(page.locator('.timer-section button:has-text("Start")')).toBeVisible(); // paused: the same button starts it again
    await page.locator('[title="Day plan"]').first().click();
    await expect(strip(page)).toBeVisible();

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Outline essay 1');
    await input.press('Enter');

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to Up next.');
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');
  });

  test('a task deleted on another device is given back when moved, not announced as moved', async ({ page }) => {
    await open(page, {
      withMay: true,
      tasks: [PLAN_WEEK, openTask('t-may', 'Essay 3', { keyResultId: 'kr-essays-may', bucket: 'backlog' })],
      krs: [ESSAYS],
    });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('"Essay 3" still counts for an earlier cycle.');
    // The task is deleted on another device; no event reaches this screen, so it still offers the move.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('the task goes elsewhere', (d: any) => {
        d.tasks.splice(d.tasks.findIndex((t: any) => t.id === 't-may'), 1);
      });
    });
    await strip(page).getByRole('button', { name: 'Move to this cycle' }).click();

    await expect(page.locator('.today-live-region')).toContainText('Couldn\'t move "Essay 3". Try again.');
    await expect(strip(page)).toBeVisible();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_today_plan') ?? 'null'));
    expect(saved?.taskIds?.[0]).not.toBe('t-may');
  });

  test('Not this cycle puts focus on the first control that is left', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Not this cycle' }).click();
    await expect(strip(page)).toHaveCount(0);
    await expect(page.locator('.today-btn-start')).toBeFocused();
  });

  test('Add to today puts the linked task at NOW', async ({ page }) => {
    // Five 3-pomodoro Do tasks fill the 13-pomodoro budget; the linked Decide task is left out of the plan.
    const busy = [1, 2, 3, 4, 5].map(i => openTask(`t-busy-${i}`, `Busy ${i}`, { estimatedPomodoros: 3 }));
    const essay = openTask('t-essay', 'Draft essay 2', { category: 'decide', bucket: 'backlog', keyResultId: 'kr-focus' });
    await open(page, { tasks: [...busy, essay] });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('Add "Draft essay 2" to today?');
    const before = await page.locator('.today-now-title').textContent();

    await strip(page).getByRole('button', { name: 'Add to today' }).click();

    // Unlike the drift nudge, which queues at the end, the cold-start prompt puts the task that moves the key result at NOW.
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Draft essay 2" to today');
    await expect(page.locator('.today-now-title')).toHaveText('Draft essay 2');
    await expect(page.locator('.today-upnext-title').first()).toHaveText(before!);
  });

  test('a task still linked to last cycle moves to this cycle and becomes NOW', async ({ page }) => {
    await open(page, {
      withMay: true,
      tasks: [PLAN_WEEK, openTask('t-may', 'Essay 3', { keyResultId: 'kr-essays-may', bucket: 'backlog' })],
      krs: [ESSAYS],
    });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('"Essay 3" still counts for an earlier cycle.');

    await strip(page).getByRole('button', { name: 'Move to this cycle' }).click();

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Moved "Essay 3" to this cycle.');
    await expect(page.locator('.today-now-title')).toHaveText('Essay 3');
    await expect.poll(async () => (await storedTasks(page)).find(t => t.id === 't-may')?.keyResultId).toBe('kr-essays');
  });

  test('Show habit highlights the row in Habits and writes nothing', async ({ page }) => {
    await open(page, { krs: [MEDITATE], habits: [HABIT], tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Show habit' }).click();

    const row = page.locator('.today-habit-item[data-habit-id="h-med"]');
    await expect(row).toHaveClass(/drift-highlight/);
    await expect(row).toBeFocused();
    await expect(strip(page)).toHaveCount(0);
    await page.evaluate(() => (window as any).__flushAutomergeQueue());
    const habits = await page.evaluate(async () => (await import('/src/lib/habit-storage.ts')).loadHabits());
    expect(habits[0].ticks).toEqual([]);
  });

  test('Not this cycle ends it for the month: today, tomorrow and after a reload', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Not this cycle' }).click();

    await expect(strip(page)).toHaveCount(0);
    await expect(page.locator('.today-live-region')).toContainText('No start reminder this cycle.');
    expect((await firstWinState(page)).coldStart).toMatchObject({ month: '2026-06', dismissed: true });

    await reloadAt(page, JUN_3);
    await expect(strip(page)).toHaveCount(0);
    await reloadAt(page, JUN_4);
    await expect(strip(page)).toHaveCount(0);
  });

  test('it shows on at most 3 days, then stays away for the rest of the window', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] }, JUN_2);
    await expect(strip(page)).toBeVisible();
    await reloadAt(page, JUN_3);
    await expect(strip(page)).toBeVisible();
    await reloadAt(page, JUN_4);
    await expect(strip(page)).toBeVisible();
    expect((await firstWinState(page)).coldStart.shownOn).toEqual(['2026-06-02', '2026-06-03', '2026-06-04']);

    await reloadAt(page, JUN_5);
    await expect(strip(page)).toHaveCount(0);
    // A day it already showed on still shows if the page is opened again that day.
    await reloadAt(page, JUN_4);
    await expect(strip(page)).toBeVisible();
  });

  test('day 7 is the last day of the window; day 8 is not', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] }, JUN_7);
    await expect(strip(page)).toBeVisible();
    await reloadAt(page, JUN_8);
    await expect(strip(page)).toHaveCount(0);
  });

  test('a key result created late in the month gets its own seven days', async ({ page }) => {
    const late = kr('kr-focus', 'focus_pomodoros', { title: 'Finish 20 focus pomodoros', createdAt: '2026-06-20T09:00:00.000Z' });
    await open(page, { krs: [late], tasks: [PLAN_WEEK] }, new Date('2026-06-22T12:00:00.000Z'));
    await expect(strip(page)).toBeVisible();
    await reloadAt(page, new Date('2026-06-27T12:00:00.000Z')); // day 8 of its window
    await expect(strip(page)).toHaveCount(0);
  });

  test('manual key results never trigger it or hold it back', async ({ page }) => {
    const manual = kr('kr-manual', 'manual', { title: 'Read 12 books', unit: 'books', currentValue: 3, order: 0 });
    await open(page, { krs: [manual], tasks: [PLAN_WEEK] });
    await expect(strip(page)).toHaveCount(0);

    await open(page, { krs: [manual, { ...FOCUS, order: 1 }], tasks: [PLAN_WEEK] });
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Finish 20 focus pomodoros');
  });

  test('on a day both are due it takes the slot ahead of the weekly review prompt, which has the next day', async ({ page }) => {
    // December 2026 opens with the week of Mon Nov 30, so that week's review is due from Mon Dec 7, which
    // is also day 7 of the cold-start window (Dec 1 to 7). The key result predates the week: a review is due.
    const dec = { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-11-25T09:00:00.000Z' };
    const old = kr('kr-focus', 'focus_pomodoros', { title: 'Finish 20 focus pomodoros', createdAt: '2026-11-25T09:00:00.000Z' });
    await open(page, { cycle: dec, krs: [old], tasks: [PLAN_WEEK], reviewed: false }, MON_DEC_7);
    await expect(strip(page)).toBeVisible();
    await expect(reviewStrip(page)).toHaveCount(0);

    await strip(page).getByRole('button', { name: 'Not this cycle' }).click();
    await expect(strip(page)).toHaveCount(0);
    await expect(reviewStrip(page)).toHaveCount(0); // one prompt per day: the slot is spent

    await reloadAt(page, TUE_DEC_8); // the window is over and the review is still due
    await expect(strip(page)).toHaveCount(0);
    await expect(reviewStrip(page)).toBeVisible();
  });

  test('once a key result moves, the prompt is gone', async ({ page }) => {
    const done = [{
      date: '2026-06-03', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
      sessions: [{ startedAt: '2026-06-03T09:00:00.000Z', endedAt: '2026-06-03T09:25:00.000Z', type: 'focus', taskId: 't-linked', completed: true }],
    }];
    await open(page, {
      tasks: [PLAN_WEEK, openTask('t-linked', 'Linked task', { keyResultId: 'kr-focus', bucket: 'backlog' })],
      history: done,
    });
    await expect(strip(page)).toHaveCount(0);
  });
});

test.describe('RFC 0004 first-progress line', () => {
  const SESSION_TODAY = (taskId: string) => [{
    date: '2026-06-03', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
    sessions: [{ startedAt: '2026-06-03T09:00:00.000Z', endedAt: '2026-06-03T09:25:00.000Z', type: 'focus', taskId, completed: true }],
  }];
  const LINKED = openTask('t-linked', 'Linked task', { keyResultId: 'kr-focus' });

  /** A first pomodoro finishes: a real one cannot under a fixed clock, so its session is written and screens are told. */
  async function finishFirstPomodoro(page: Page) {
    await page.evaluate(async (history) => {
      await (await import('/src/lib/pomodoro-storage.ts')).saveHistory(history as never);
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    }, SESSION_TODAY('t-linked'));
  }

  const line = (page: Page) => page.locator('.today-first-move');

  test('the day the first key result leaves zero, one quiet line says so, and Hide keeps it away', async ({ page }) => {
    await open(page, { tasks: [LINKED] });
    await expect.poll(async () => (await firstWinState(page)).zeroSeen).toEqual({ month: '2026-06', date: '2026-06-03' });
    await expect(line(page)).toHaveCount(0);

    await finishFirstPomodoro(page);

    await expect(line(page).locator('.today-one-change-text'))
      .toHaveText('First progress this cycle: Finish 20 focus pomodoros, 1 of 20 pomodoros.');
    await expect(line(page).getByRole('button', { name: 'Hide the first progress line' })).toBeVisible();
    expect((await firstWinState(page)).firstMove).toMatchObject({ month: '2026-06', krId: 'kr-focus', value: 1, date: '2026-06-03', hidden: false });

    await reloadAt(page, JUN_3);
    await expect(line(page)).toBeVisible(); // still today: the line stays until the end of the day

    await line(page).getByRole('button', { name: 'Hide the first progress line' }).click();
    await expect(line(page)).toHaveCount(0);
    await expect(page.locator('.today-btn-start')).toBeFocused(); // the button that was focused is gone: not the page body
    await reloadAt(page, JUN_3);
    await expect(line(page)).toHaveCount(0);
  });

  test('it is gone the next day', async ({ page }) => {
    await open(page, { tasks: [LINKED] });
    await expect.poll(async () => (await firstWinState(page)).zeroSeen).not.toBeNull();
    await finishFirstPomodoro(page);
    await expect(line(page)).toBeVisible();

    await reloadAt(page, JUN_4);
    await expect(line(page)).toHaveCount(0);
  });

  test('a user who already had progress never sees it', async ({ page }) => {
    await open(page, { tasks: [LINKED], history: SESSION_TODAY('t-linked') });
    await expect(line(page)).toHaveCount(0);
    expect((await firstWinState(page)).zeroSeen).toBeNull();
  });

  test('a first move that happens while the window is hidden records nothing, and shows when it comes back', async ({ page }) => {
    // The window is hidden while the flag is set (closing myOKR hides it to the tray).
    await page.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => (window.localStorage.getItem('test_window_hidden') === '1' ? 'hidden' : 'visible'),
      });
    });
    await open(page, { tasks: [LINKED] });
    await expect.poll(async () => (await firstWinState(page)).zeroSeen).not.toBeNull();
    await page.evaluate(() => {
      window.localStorage.setItem('test_window_hidden', '1');
      document.dispatchEvent(new Event('visibilitychange')); // the window goes to the tray
    });

    await finishFirstPomodoro(page);
    // The data is in: the ring reads 1 of the budget (a bare 'contains 1' is already true of 0/13).
    await expect(page.locator('.today-pomo-ring-content .today-stat-value')).toHaveText(/^1\//);
    await page.waitForTimeout(400); // time for an effect that should not run to run
    expect((await firstWinState(page)).firstMove).toBeNull(); // an unseen move must not use its line up
    await expect(line(page)).toHaveCount(0);

    await page.evaluate(() => {
      window.localStorage.removeItem('test_window_hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(line(page)).toBeVisible();
  });

  test('the first-progress line sits above the One change line and the panels', async ({ page }) => {
    // Mon 14 Dec: last week (7 to 13 Dec) was reviewed with an answer, so the One change line shows and no review prompt does.
    const answered = {
      id: 'r-dec-7', weekStartDate: '2026-12-07', weekEndDate: '2026-12-13', cycleId: 'c-dec',
      completedAt: '2026-12-14T09:00:00.000Z', entries: [],
      prompts: [{ id: 'p1', type: 'one_change', text: 'One change for next week?', answer: 'Write before email.' }],
      pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
    };
    const before = { ...answered, id: 'r-nov-30', weekStartDate: '2026-11-30', weekEndDate: '2026-12-06', prompts: [] };
    const dec = { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-11-25T09:00:00.000Z' };
    const old = kr('kr-focus', 'focus_pomodoros', { title: 'Finish 20 focus pomodoros', createdAt: '2026-11-25T09:00:00.000Z' });
    await open(page, { cycle: dec, krs: [old], tasks: [LINKED], reviews: [before, answered] }, new Date('2026-12-14T12:00:00.000Z'));
    await expect(page.locator('.today-one-change:not(.today-first-move)')).toBeVisible();
    await expect.poll(async () => (await firstWinState(page)).zeroSeen).not.toBeNull();

    await page.evaluate(async (history) => {
      await (await import('/src/lib/pomodoro-storage.ts')).saveHistory(history as never);
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    }, [{
      date: '2026-12-14', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
      sessions: [{ startedAt: '2026-12-14T09:00:00.000Z', endedAt: '2026-12-14T09:25:00.000Z', type: 'focus', taskId: 't-linked', completed: true }],
    }]);
    await expect(line(page)).toBeVisible();

    // DOM order inside the dashboard: the first-progress line, then the One change line, then the panels.
    const order = await page.locator('.today-dashboard').evaluate(root => {
      const index = (selector: string) => {
        const el = root.querySelector(selector);
        return el ? Array.from(root.children).indexOf(el) : -1;
      };
      return { first: index('.today-first-move'), oneChange: index('.today-one-change:not(.today-first-move)'), body: index('.today-body') };
    });
    expect(order.first).toBeGreaterThanOrEqual(0);
    expect(order.oneChange).toBe(order.first + 1);
    expect(order.body).toBe(order.oneChange + 1);
  });
});
